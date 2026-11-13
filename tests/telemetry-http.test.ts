import { execFile } from 'node:child_process'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import type { Manifest } from '../packages/cli/src/manifest.js'
import { renderManifestFiles } from '../packages/cli/src/render.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const run = promisify(execFile)
const makeTempDir = useTempDirs()
const biome = join(import.meta.dirname, '../node_modules/.bin/biome')

const HTTP_TRACING = 'src/shared/telemetry/http.ts'
const HTTP_TRACING_TEST = 'src/shared/telemetry/http.test.ts'
const ADAPTER = 'src/shared/adapters/fetch-http.adapter.ts'
const CLIENT = 'src/shared/http/client.ts'

type Runtime = Manifest['runtime']

const biomeConfig = JSON.stringify({
  formatter: { indentStyle: 'space', indentWidth: 2, lineWidth: 100 },
  javascript: { formatter: { quoteStyle: 'single', semicolons: 'asNeeded' } },
  linter: { enabled: false },
  assist: { actions: { source: { organizeImports: 'on' } } },
})

const manifestFor = (
  runtime: Runtime,
  options: { traced: boolean; resilient: boolean; named: boolean },
): Manifest => ({
  version: 1,
  runtime,
  validation: 'zod',
  modules: {},
  capabilities: {
    config: { provider: 'zod' },
    http: { provider: 'fetch' },
    ...(options.resilient ? { resilience: { provider: 'native' } } : {}),
    ...(options.traced ? { telemetry: { provider: 'otel' } } : {}),
  },
  jobs: [],
  schedules: [],
  listeners: [],
  httpClients: options.named ? [{ name: 'billing', baseUrl: 'https://billing.test' }] : [],
  websockets: [],
  mcpTools: [],
  files: {},
})

async function makeProject(runtime: Runtime) {
  const cwd = await makeTempDir()
  await runCli(
    [
      'create-kivo',
      'my-api',
      '--yes',
      '--skip-install',
      '--skip-git',
      ...(runtime === 'node' ? ['--runtime', 'node'] : []),
    ],
    { cwd },
  )
  return join(cwd, 'my-api')
}

const kivo = (root: string, ...args: string[]) => runCli(['kivo', ...args], { cwd: root })

async function snapshot(dir: string, prefix = ''): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.kivo') continue
    const rel = `${prefix}${entry.name}`
    if (entry.isDirectory()) Object.assign(out, await snapshot(dir, `${rel}/`))
    else out[rel] = await readFile(join(dir, rel), 'utf8')
  }
  return out
}

type Install = [string, string]

const stacks: { name: string; resilient: boolean; named: boolean }[] = [
  { name: 'plain', resilient: false, named: false },
  { name: 'resilience', resilient: true, named: false },
  { name: 'resilience and a named client', resilient: true, named: true },
]

async function install(root: string, steps: Install[], named: boolean) {
  for (const [name, provider] of steps) {
    const result = await kivo(root, 'add', name, '--provider', provider)
    expect(result.code, `${name}\n${result.stderr}`).toBe(0)
  }
  if (named) {
    const result = await kivo(
      root,
      'g',
      'http-client',
      'billing',
      '--base-url',
      'https://billing.test',
    )
    expect(result.code, result.stderr).toBe(0)
  }
}

const baseInstalls = (resilient: boolean): Install[] => [
  ['config', 'zod'],
  ['http', 'fetch'],
  ...(resilient ? ([['resilience', 'native']] as Install[]) : []),
]

describe.each(['node', 'cloudflare-workers'] as const)('telemetry http spans: %s', (runtime) => {
  describe.each(stacks)('$name', ({ resilient, named }) => {
    it('renders the tracing files only when telemetry and http are both installed', () => {
      const traced = Object.keys(
        renderManifestFiles(manifestFor(runtime, { traced: true, resilient, named })),
      )
      const plain = Object.keys(
        renderManifestFiles(manifestFor(runtime, { traced: false, resilient, named })),
      )

      expect(traced).toEqual(expect.arrayContaining([HTTP_TRACING, HTTP_TRACING_TEST]))
      expect(plain).not.toContain(HTTP_TRACING)
      expect(plain).not.toContain(HTTP_TRACING_TEST)
      expect(plain.filter((path) => path.includes('/telemetry/'))).toEqual([])
    })

    it('renders every file byte-identical to biome format', async () => {
      const dir = await makeTempDir()
      await writeFile(join(dir, 'biome.json'), biomeConfig)
      const files = renderManifestFiles(manifestFor(runtime, { traced: true, resilient, named }))
      const written: string[] = []
      for (const [path, contents] of Object.entries(files)) {
        if (!path.endsWith('.ts')) continue
        const target = join(dir, path)
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, contents)
        written.push(target)
      }

      await expect(run(biome, ['check', '--config-path', dir, ...written])).resolves.toBeDefined()
    })

    it('yields the same files whichever side is installed first', async () => {
      const telemetryFirst = await makeProject(runtime)
      const telemetryLast = await makeProject(runtime)
      await install(
        telemetryFirst,
        [['config', 'zod'], ['telemetry', 'otel'], ...baseInstalls(resilient).slice(1)],
        named,
      )
      await install(telemetryLast, [...baseInstalls(resilient), ['telemetry', 'otel']], named)

      const first = await snapshot(telemetryFirst)
      const last = await snapshot(telemetryLast)

      expect(first).toEqual(last)
      expect(Object.keys(first)).toEqual(expect.arrayContaining([HTTP_TRACING, ADAPTER, CLIENT]))
      const manifests = await Promise.all(
        [telemetryFirst, telemetryLast].map(async (root) =>
          JSON.parse(await readFile(join(root, '.kivo/manifest.json'), 'utf8')),
        ),
      )
      expect(manifests[0].files).toEqual(manifests[1].files)
    })

    it('rewrites the http files when telemetry arrives and reinstalling changes nothing', async () => {
      const root = await makeProject(runtime)
      await install(root, baseInstalls(resilient), named)

      const added = await kivo(root, 'add', 'telemetry', '--provider', 'otel')

      expect(added.code, added.stderr).toBe(0)
      expect(added.stdout).toContain(`update ${ADAPTER}`)
      expect(added.stdout).toContain(`create ${HTTP_TRACING}`)
      const rerun = await kivo(root, 'add', 'telemetry', '--provider', 'otel')
      expect(rerun.code).toBe(0)
      expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)
    })

    it('conflicts on an edited http adapter and writes nothing', async () => {
      const root = await makeProject(runtime)
      await install(root, baseInstalls(resilient), named)
      await writeFile(
        join(root, ADAPTER),
        `${await readFile(join(root, ADAPTER), 'utf8')}\nexport const mine = 1\n`,
      )
      const before = await snapshot(root)

      const added = await kivo(root, 'add', 'telemetry', '--provider', 'otel')

      expect(added.code).toBe(3)
      expect(added.stdout).toContain(`conflict ${ADAPTER}`)
      expect(await snapshot(root)).toEqual(before)
    })
  })

  it('keeps the tracing files consistent across a runtime round trip', async () => {
    const root = await makeProject(runtime)
    await install(root, [...baseInstalls(true), ['telemetry', 'otel']], true)
    const other = runtime === 'node' ? 'cloudflare-workers' : 'node'

    const away = await kivo(root, 'set', 'runtime', other)
    const back = await kivo(root, 'set', 'runtime', runtime)

    expect(away.code, away.stderr).toBe(0)
    expect(back.code, back.stderr).toBe(0)
    expect(await readFile(join(root, HTTP_TRACING), 'utf8')).toBeTruthy()
    const rerun = await kivo(root, 'add', 'telemetry', '--provider', 'otel')
    expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)
  })
})

describe('http tracing on workers needs AsyncLocalStorage', () => {
  it.each([
    ['telemetry', 'cloudflare-workers', true],
    ['http', 'cloudflare-workers', true],
    ['telemetry', 'node', false],
    ['http', 'node', false],
  ] as const)(
    'hints the compatibility flag when %s is added last on %s: %s',
    async (last, runtime, hinted) => {
      const root = await makeProject(runtime)
      const first: Install[] =
        last === 'telemetry'
          ? baseInstalls(false)
          : [
              ['config', 'zod'],
              ['telemetry', 'otel'],
            ]
      await install(root, first, false)

      const added = await kivo(
        root,
        'add',
        last,
        '--provider',
        last === 'telemetry' ? 'otel' : 'fetch',
      )

      expect(added.code, added.stderr).toBe(0)
      expect(added.stdout.includes('nodejs_als')).toBe(hinted)
    },
  )
})

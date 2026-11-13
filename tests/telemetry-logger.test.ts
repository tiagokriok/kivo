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

type Runtime = Manifest['runtime']
type Install = [string, string]

const biomeConfig = JSON.stringify({
  formatter: { indentStyle: 'space', indentWidth: 2, lineWidth: 100 },
  javascript: { formatter: { quoteStyle: 'single', semicolons: 'asNeeded' } },
  linter: { enabled: false },
  assist: { actions: { source: { organizeImports: 'on' } } },
})

const LOG_CONTEXT_PATH = 'src/shared/telemetry/log-context.ts'
const TRACING_PATH = 'src/shared/telemetry/tracing.ts'

const adapterPaths: Record<string, string> = {
  console: 'src/shared/adapters/console-logger.adapter.ts',
  pino: 'src/shared/adapters/pino-logger.adapter.ts',
}

const stacks: { name: string; runtime: Runtime; provider: string }[] = [
  { name: 'node console', runtime: 'node', provider: 'console' },
  { name: 'node pino', runtime: 'node', provider: 'pino' },
  { name: 'workers console', runtime: 'cloudflare-workers', provider: 'console' },
]

const manifestFor = (runtime: Runtime, provider: string, traced: boolean): Manifest => ({
  version: 1,
  runtime,
  validation: 'zod',
  modules: {},
  capabilities: {
    config: { provider: 'zod' },
    logger: { provider },
    ...(traced ? { telemetry: { provider: 'otel' } } : {}),
  },
  jobs: [],
  schedules: [],
  listeners: [],
  httpClients: [],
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

async function install(root: string, steps: Install[]) {
  for (const [name, provider] of steps) {
    const result = await kivo(root, 'add', name, '--provider', provider)
    expect(result.code, `${name}\n${result.stderr}`).toBe(0)
  }
}

describe.each(stacks)('telemetry with logger: $name', ({ runtime, provider }) => {
  it('renders the log context only when telemetry is installed', () => {
    const without = Object.keys(renderManifestFiles(manifestFor(runtime, provider, false)))
    const traced = Object.keys(renderManifestFiles(manifestFor(runtime, provider, true)))

    expect(without).not.toContain(LOG_CONTEXT_PATH)
    expect(without).not.toContain(TRACING_PATH)
    expect(traced).toContain(LOG_CONTEXT_PATH)
    expect(traced).toContain(TRACING_PATH)
  })

  it('renders a different adapter when telemetry is installed', () => {
    const path = adapterPaths[provider] as string
    const without = renderManifestFiles(manifestFor(runtime, provider, false))
    const traced = renderManifestFiles(manifestFor(runtime, provider, true))

    expect(traced[path]).not.toBe(without[path])
  })

  it('renders every file byte-identical to biome format', async () => {
    const dir = await makeTempDir()
    await writeFile(join(dir, 'biome.json'), biomeConfig)
    const files = renderManifestFiles(manifestFor(runtime, provider, true))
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

  it('rewrites the logger adapter when telemetry is added later', async () => {
    const root = await makeProject(runtime)
    await install(root, [
      ['config', 'zod'],
      ['logger', provider],
    ])

    const added = await kivo(root, 'add', 'telemetry', '--provider', 'otel')

    expect(added.code, added.stderr).toBe(0)
    expect(added.stdout).toContain(`update ${adapterPaths[provider]}`)
    expect(added.stdout).toContain(`create ${LOG_CONTEXT_PATH}`)
  })

  it('yields the same files whichever side is installed first', async () => {
    const telemetryFirst = await makeProject(runtime)
    const telemetryLast = await makeProject(runtime)
    await install(telemetryFirst, [
      ['config', 'zod'],
      ['telemetry', 'otel'],
      ['logger', provider],
    ])
    await install(telemetryLast, [
      ['config', 'zod'],
      ['logger', provider],
      ['telemetry', 'otel'],
    ])

    const first = await snapshot(telemetryFirst)
    const last = await snapshot(telemetryLast)

    expect(Object.keys(first).sort()).toEqual(Object.keys(last).sort())
    expect(first).toEqual(last)
    const manifests = await Promise.all(
      [telemetryFirst, telemetryLast].map(async (root) =>
        JSON.parse(await readFile(join(root, '.kivo/manifest.json'), 'utf8')),
      ),
    )
    expect(manifests[0].files).toEqual(manifests[1].files)
  })

  it('reinstalling changes nothing', async () => {
    const root = await makeProject(runtime)
    const all: Install[] = [
      ['config', 'zod'],
      ['logger', provider],
      ['telemetry', 'otel'],
    ]
    await install(root, all)

    for (const [name, p] of all) {
      const rerun = await kivo(root, 'add', name, '--provider', p)
      expect(rerun.code, name).toBe(0)
      expect(rerun.stdout, name).not.toMatch(/^(create|update|delete) /m)
    }
  })

  it('conflicts on an edited logger adapter and writes nothing', async () => {
    const root = await makeProject(runtime)
    await install(root, [
      ['config', 'zod'],
      ['logger', provider],
    ])
    const path = adapterPaths[provider] as string
    await writeFile(
      join(root, path),
      `${await readFile(join(root, path), 'utf8')}\nexport const mine = 1\n`,
    )
    const before = await snapshot(root)

    const added = await kivo(root, 'add', 'telemetry', '--provider', 'otel')

    expect(added.code).toBe(3)
    expect(added.stdout).toContain(`conflict ${path}`)
    expect(await snapshot(root)).toEqual(before)
  })
})

describe('logger provider swap with telemetry', () => {
  it.each([
    ['console', 'pino'],
    ['pino', 'console'],
  ])('keeps the log context when swapping %s for %s', async (from, to) => {
    const root = await makeProject('node')
    await install(root, [
      ['config', 'zod'],
      ['telemetry', 'otel'],
      ['logger', from],
    ])

    await install(root, [['logger', to]])

    const files = Object.keys(await snapshot(root))
    expect(files).toContain(LOG_CONTEXT_PATH)
    expect(files).toContain(adapterPaths[to])
    expect(files).not.toContain(adapterPaths[from])
  })
})

describe('logger correlation needs AsyncLocalStorage on workers', () => {
  it('hints the compatibility flag with logger and telemetry', async () => {
    const root = await makeProject('cloudflare-workers')
    await install(root, [
      ['config', 'zod'],
      ['logger', 'console'],
    ])

    const added = await kivo(root, 'add', 'telemetry', '--provider', 'otel')

    expect(added.code, added.stderr).toBe(0)
    expect(added.stdout).toContain('nodejs_als')
  })

  it('keeps node free of the hint', async () => {
    const root = await makeProject('node')
    await install(root, [
      ['config', 'zod'],
      ['logger', 'console'],
    ])

    const added = await kivo(root, 'add', 'telemetry', '--provider', 'otel')

    expect(added.stdout).not.toContain('nodejs_als')
  })

  it('adds nothing traced without a logger', async () => {
    const root = await makeProject('node')
    await install(root, [
      ['config', 'zod'],
      ['telemetry', 'otel'],
    ])

    const files = Object.keys(await snapshot(root))
    expect(files).not.toContain(LOG_CONTEXT_PATH)
    expect(files).not.toContain(TRACING_PATH)
  })
})

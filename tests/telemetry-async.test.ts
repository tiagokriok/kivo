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

const queueAdapterPaths: Record<string, string> = {
  memory: 'src/shared/adapters/memory-queue.adapter.ts',
  bullmq: 'src/shared/adapters/bullmq-queue.adapter.ts',
  'cloudflare-queues': 'src/shared/adapters/cloudflare-queue.adapter.ts',
}

const stacks: { name: string; runtime: Runtime; installs: Install[] }[] = [
  {
    name: 'node memory queue',
    runtime: 'node',
    installs: [
      ['queue', 'memory'],
      ['events', 'memory'],
      ['scheduler', 'native'],
    ],
  },
  {
    name: 'node bullmq',
    runtime: 'node',
    installs: [
      ['queue', 'bullmq'],
      ['scheduler', 'native'],
    ],
  },
  {
    name: 'workers memory queue',
    runtime: 'cloudflare-workers',
    installs: [
      ['queue', 'memory'],
      ['events', 'memory'],
    ],
  },
  {
    name: 'workers cloudflare queues',
    runtime: 'cloudflare-workers',
    installs: [
      ['queue', 'cloudflare-queues'],
      ['events', 'memory'],
      ['scheduler', 'native'],
    ],
  },
]

const manifestFor = (runtime: Runtime, installs: Install[], traced: boolean): Manifest => ({
  version: 1,
  runtime,
  validation: 'zod',
  modules: {},
  capabilities: {
    config: { provider: 'zod' },
    ...Object.fromEntries(installs.map(([name, provider]) => [name, { provider }])),
    ...(traced ? { telemetry: { provider: 'otel' } } : {}),
  },
  jobs: [{ name: 'send-welcome' }],
  schedules: [{ name: 'tick', cron: '*/5 * * * *' }],
  listeners: [{ name: 'user-created', event: 'user-created' }],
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

describe.each(stacks)('telemetry across async capabilities: $name', ({ runtime, installs }) => {
  it('renders no tracing files when telemetry is not installed', () => {
    const paths = Object.keys(renderManifestFiles(manifestFor(runtime, installs, false)))

    expect(paths.filter((path) => /\/telemetry\/|\.tracing\.test\.ts$/.test(path))).toEqual([])
  })

  it('rewrites the managed files of what is already installed', async () => {
    const root = await makeProject(runtime)
    await install(root, [['config', 'zod'], ...installs])

    const added = await kivo(root, 'add', 'telemetry', '--provider', 'otel')

    expect(added.code, added.stderr).toBe(0)
    const queue = installs.find(([name]) => name === 'queue')?.[1] ?? ''
    expect(added.stdout).toContain(`update ${queueAdapterPaths[queue]}`)
    expect(added.stdout).toContain('create src/shared/telemetry/tracing.ts')
  })

  it('renders every file byte-identical to biome format', async () => {
    const dir = await makeTempDir()
    await writeFile(join(dir, 'biome.json'), biomeConfig)
    const files = renderManifestFiles(manifestFor(runtime, installs, true))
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
    await install(telemetryFirst, [['config', 'zod'], ['telemetry', 'otel'], ...installs])
    await install(telemetryLast, [['config', 'zod'], ...installs, ['telemetry', 'otel']])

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
    const all: Install[] = [...installs, ['telemetry', 'otel']]
    await install(root, [['config', 'zod'], ...all])

    for (const [name, provider] of all) {
      const rerun = await kivo(root, 'add', name, '--provider', provider)
      expect(rerun.code, name).toBe(0)
      expect(rerun.stdout, name).not.toMatch(/^(create|update|delete) /m)
    }
  })

  it('conflicts on an edited managed adapter and writes nothing', async () => {
    const root = await makeProject(runtime)
    await install(root, [['config', 'zod'], ...installs])
    const queue = installs.find(([name]) => name === 'queue')?.[1] ?? ''
    const path = queueAdapterPaths[queue] as string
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

describe('async tracing on workers needs AsyncLocalStorage', () => {
  it.each([
    [[['queue', 'memory']], true],
    [[['events', 'memory']], true],
    [[['scheduler', 'native']], true],
    [[], false],
  ] as [Install[], boolean][])(
    'hints the compatibility flag for %j: %s',
    async (installs, hinted) => {
      const root = await makeProject('cloudflare-workers')
      await install(root, [['config', 'zod'], ...installs])

      const added = await kivo(root, 'add', 'telemetry', '--provider', 'otel')

      expect(added.code, added.stderr).toBe(0)
      expect(added.stdout.includes('nodejs_als')).toBe(hinted)
    },
  )

  it('adds the async-hooks types on workers only and survives a runtime round trip', async () => {
    const root = await makeProject('cloudflare-workers')
    await install(root, [
      ['config', 'zod'],
      ['queue', 'memory'],
      ['telemetry', 'otel'],
    ])
    const types = join(root, 'src/shared/telemetry/async-hooks.d.ts')
    expect(await readFile(types, 'utf8')).toBeTruthy()

    const toNode = await kivo(root, 'set', 'runtime', 'node')

    expect(toNode.code, toNode.stderr).toBe(0)
    await expect(readFile(types, 'utf8')).rejects.toThrow()
    expect(await readFile(join(root, 'src/shared/telemetry/tracing.ts'), 'utf8')).toBeTruthy()
    const toWorkers = await kivo(root, 'set', 'runtime', 'cloudflare-workers')
    expect(toWorkers.code, toWorkers.stderr).toBe(0)
    expect(await readFile(types, 'utf8')).toBeTruthy()
  })

  it('keeps node free of the hint', async () => {
    const root = await makeProject('node')
    await install(root, [
      ['config', 'zod'],
      ['queue', 'memory'],
    ])

    const added = await kivo(root, 'add', 'telemetry', '--provider', 'otel')

    expect(added.stdout).not.toContain('nodejs_als')
  })
})

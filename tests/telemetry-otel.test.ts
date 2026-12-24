import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { capabilities, installedMiddleware } from '../packages/cli/src/capabilities.js'
import type { Manifest } from '../packages/cli/src/manifest.js'
import { renderManifestFiles } from '../packages/cli/src/render.js'
import { versions } from '../packages/cli/src/versions.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const run = promisify(execFile)
const makeTempDir = useTempDirs()
const biome = join(import.meta.dirname, '../node_modules/.bin/biome')

const PORT = 'src/shared/ports/telemetry.port.ts'
const ADAPTER = 'src/shared/adapters/otel-telemetry.adapter.ts'
const ADAPTER_TEST = 'src/shared/adapters/otel-telemetry.adapter.test.ts'
const MIDDLEWARE = 'src/shared/middleware/telemetry.middleware.ts'
const CLIENT = 'src/shared/telemetry/client.ts'
const STATIC_PATHS = [PORT, ADAPTER, ADAPTER_TEST, MIDDLEWARE, CLIENT]

const base: Manifest['capabilities'] = {
  config: { provider: 'zod' },
  telemetry: { provider: 'otel' },
}

const manifestFor = (
  runtime: Manifest['runtime'],
  installed: Manifest['capabilities'] = base,
): Manifest => ({
  version: 1,
  runtime,
  validation: 'zod',
  modules: {},
  capabilities: installed,
  jobs: [],
  schedules: [],
  listeners: [],
  httpClients: [],
  websockets: [],
  mcpTools: [],
  files: {},
})

const biomeConfig = JSON.stringify({
  formatter: { indentStyle: 'space', indentWidth: 2, lineWidth: 100 },
  javascript: { formatter: { quoteStyle: 'single', semicolons: 'asNeeded' } },
  linter: { enabled: false },
  assist: { actions: { source: { organizeImports: 'on' } } },
})

async function makeProject(...flags: string[]) {
  const cwd = await makeTempDir()
  await runCli(['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', ...flags], {
    cwd,
  })
  return join(cwd, 'my-api')
}

const kivo = (root: string, ...args: string[]) => runCli(['kivo', ...args], { cwd: root })
const read = (root: string, path: string) => readFile(join(root, path), 'utf8')
const readManifest = async (root: string) => JSON.parse(await read(root, '.kivo/manifest.json'))

const providerFor = (name: string) =>
  name === 'config' ? 'zod' : name === 'scheduler' ? 'native' : 'otel'

describe('telemetry capability', () => {
  it('is registered with an otel provider for both runtimes that requires config', () => {
    const provider = capabilities.telemetry?.providers.otel

    expect(provider?.runtimes).toEqual(['cloudflare-workers', 'node'])
    expect(provider?.requires?.capabilities).toEqual(['config'])
  })

  it('pins every OpenTelemetry dependency to an exact version', () => {
    const dependencies = capabilities.telemetry?.providers.otel?.dependencies ?? []

    expect(dependencies.length).toBeGreaterThan(0)
    for (const dependency of dependencies) {
      expect(dependency).toMatch(/^@opentelemetry\/[a-z-]+@\d+\.\d+\.\d+$/)
    }
    expect(versions.otelApi).toMatch(/^\d+\.\d+\.\d+$/)
  })

  it.each(['cloudflare-workers', 'node'] as const)('renders managed files on %s', (runtime) => {
    const files = renderManifestFiles(manifestFor(runtime))

    expect(Object.keys(files)).toEqual(expect.arrayContaining(STATIC_PATHS))
  })

  it('renders nothing when not installed', () => {
    const files = renderManifestFiles(manifestFor('node', { config: { provider: 'zod' } }))

    for (const path of STATIC_PATHS) expect(Object.keys(files)).not.toContain(path)
  })

  it('runs before every other middleware so rejected requests still get a span', () => {
    const provider = capabilities.telemetry?.providers.otel
    const snippets = installedMiddleware(
      manifestFor('node', {
        config: { provider: 'zod' },
        logger: { provider: 'console' },
        cors: { provider: 'hono' },
        'rate-limit': { provider: 'memory' },
        telemetry: { provider: 'otel' },
      }),
    )

    expect(snippets).toHaveLength(4)
    expect(snippets[0]).toBe(provider?.middleware)
  })

  it('wraps the managed workers handlers and leaves node alone', () => {
    const provider = capabilities.telemetry?.providers.otel

    expect(provider?.entryWrappers?.(manifestFor('cloudflare-workers'))).toHaveLength(1)
    expect(provider?.entryWrappers?.(manifestFor('node'))).toEqual([])
  })

  it('changes the managed workers handlers when installed', () => {
    const without = renderManifestFiles(
      manifestFor('cloudflare-workers', { config: { provider: 'zod' } }),
    )
    const files = renderManifestFiles(manifestFor('cloudflare-workers'))

    expect(files['src/handlers.generated.ts']).not.toBe(without['src/handlers.generated.ts'])
  })

  it.each([
    ['cloudflare-workers', {}],
    ['node', {}],
    [
      'node',
      {
        logger: { provider: 'console' },
        cors: { provider: 'hono' },
        scheduler: { provider: 'native' },
      },
    ],
    [
      'cloudflare-workers',
      { scheduler: { provider: 'native' }, queue: { provider: 'cloudflare-queues' } },
    ],
  ] as const)(
    'rendered files are byte-identical to biome format: %s %j',
    async (runtime, extra) => {
      const dir = await makeTempDir()
      await writeFile(join(dir, 'biome.json'), biomeConfig)
      const files = renderManifestFiles(manifestFor(runtime, { ...base, ...extra }))
      const paths = [
        ...STATIC_PATHS,
        'src/config.ts',
        'src/env.ts',
        'src/handlers.generated.ts',
        'src/middleware.generated.ts',
      ].filter((path) => path in files)
      const written: string[] = []
      for (const [index, path] of paths.entries()) {
        const file = join(dir, `${index}.ts`)
        await writeFile(file, files[path] as string)
        written.push(file)
      }

      await expect(run(biome, ['check', '--config-path', dir, ...written])).resolves.toBeDefined()
    },
  )
})

describe.each(['cloudflare-workers', 'node'] as const)('kivo add telemetry (%s)', (runtime) => {
  const create = () => makeProject(...(runtime === 'node' ? ['--runtime', 'node'] : []))
  const withConfig = async () => {
    const root = await create()
    await kivo(root, 'add', 'config', '--provider', 'zod')
    return root
  }

  it('requires config and writes nothing without it', async () => {
    const root = await create()

    const result = await kivo(root, 'add', 'telemetry', '--provider', 'otel')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('kivo add config')
    expect((await readManifest(root)).capabilities.telemetry).toBeUndefined()
  })

  it('creates the files, records the capability and hints the pinned install', async () => {
    const root = await withConfig()

    const result = await kivo(root, 'add', 'telemetry', '--provider', 'otel')

    expect(result.code, result.stderr).toBe(0)
    for (const path of STATIC_PATHS) {
      expect(result.stdout).toContain(`create ${path}`)
      expect(await read(root, path)).toBeTruthy()
    }
    expect(result.stdout).toContain('update src/config.ts')
    expect(result.stdout).toContain('update src/middleware.generated.ts')
    expect(result.stdout).toContain(`@opentelemetry/api@${versions.otelApi}`)
    expect((await readManifest(root)).capabilities.telemetry).toEqual({ provider: 'otel' })
  })

  it('rerun changes nothing and --dry-run writes nothing', async () => {
    const root = await withConfig()
    const dry = await kivo(root, 'add', 'telemetry', '--provider', 'otel', '--dry-run')
    expect(dry.code).toBe(0)
    expect((await readManifest(root)).capabilities.telemetry).toBeUndefined()
    await kivo(root, 'add', 'telemetry', '--provider', 'otel')

    const rerun = await kivo(root, 'add', 'telemetry', '--provider', 'otel')

    expect(rerun.code).toBe(0)
    expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)
  })

  it('set runtime keeps telemetry rendered', async () => {
    const root = await withConfig()
    await kivo(root, 'add', 'telemetry', '--provider', 'otel')

    const result = await kivo(
      root,
      'set',
      'runtime',
      runtime === 'node' ? 'cloudflare-workers' : 'node',
    )

    expect(result.code, result.stderr).toBe(0)
    expect(await read(root, CLIENT)).toBeTruthy()
  })
})

describe('telemetry on workers', () => {
  it('rewrites the managed handlers when installed', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')
    const before = await read(root, 'src/handlers.generated.ts')

    const added = await kivo(root, 'add', 'telemetry', '--provider', 'otel')

    expect(added.stdout).toContain('update src/handlers.generated.ts')
    expect(await read(root, 'src/handlers.generated.ts')).not.toBe(before)
  })
})

describe('telemetry on node', () => {
  async function addInOrder(root: string, names: string[]) {
    for (const name of names) {
      const result = await kivo(root, 'add', name, '--provider', providerFor(name))
      expect(result.code, result.stderr).toBe(0)
    }
  }

  it('wires an unedited src/index.ts, is idempotent and survives a runtime round trip', async () => {
    const root = await makeProject('--runtime', 'node')
    const starter = await read(root, 'src/index.ts')
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const added = await kivo(root, 'add', 'telemetry', '--provider', 'otel')

    expect(added.code, added.stderr).toBe(0)
    expect(added.stdout).toContain('update src/index.ts')
    const wired = await read(root, 'src/index.ts')
    expect(wired).not.toBe(starter)
    const rerun = await kivo(root, 'add', 'telemetry', '--provider', 'otel')
    expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)
    expect(rerun.stderr).not.toContain('warning')
    expect((await kivo(root, 'set', 'runtime', 'cloudflare-workers')).code).toBe(0)
    expect((await kivo(root, 'set', 'runtime', 'node')).code).toBe(0)
    expect(await read(root, 'src/index.ts')).toBe(wired)
  })

  it.each([[['config', 'scheduler', 'telemetry']], [['config', 'telemetry', 'scheduler']]])(
    'wires src/index.ts without warnings in any order: %j',
    async (order) => {
      const root = await makeProject('--runtime', 'node')
      const starter = await read(root, 'src/index.ts')

      await addInOrder(root, order)

      expect(await read(root, 'src/index.ts')).not.toBe(starter)
      for (const name of ['scheduler', 'telemetry']) {
        const rerun = await kivo(root, 'add', name, '--provider', providerFor(name))
        expect(rerun.stderr).not.toContain('warning')
        expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)
      }
    },
  )

  it('leaves an edited src/index.ts alone and warns with the wiring hint', async () => {
    const root = await makeProject('--runtime', 'node')
    const edited = `${await read(root, 'src/index.ts')}\nexport const marker = 1\n`
    await writeFile(join(root, 'src/index.ts'), edited)
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'telemetry', '--provider', 'otel')

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).not.toContain('update src/index.ts')
    expect(result.stderr).toContain('startTelemetry')
    expect(await read(root, 'src/index.ts')).toBe(edited)
  })

  it('flushes before exiting when the signal is repeated', async () => {
    const client = renderManifestFiles(manifestFor('node'))[CLIENT] ?? ''
    const start = client.indexOf('export function startTelemetry')
    expect(start).toBeGreaterThan(-1)
    const script = join(await makeTempDir(), 'client.mjs')
    await writeFile(
      script,
      `const telemetry = {
  shutdown: () => new Promise((resolve) => setTimeout(resolve, 300)).then(() => console.log('flushed')),
}
const getTelemetry = () => telemetry
${stripTypeScriptTypes(client.slice(start))}
startTelemetry()
setInterval(() => {}, 1000)
console.log('ready')
`,
    )
    const child = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'inherit'] })
    let output = ''
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk
    })
    const closed = once(child, 'close')
    await once(child.stdout, 'data')

    child.kill('SIGTERM')
    await setTimeout(50)
    child.kill('SIGTERM')

    expect(await closed).toEqual([null, 'SIGTERM'])
    expect(output).toContain('flushed')
  })
})

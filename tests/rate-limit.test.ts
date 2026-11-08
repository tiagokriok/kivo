import { execFile } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { capabilities, renderMiddlewareRegistry } from '../packages/cli/src/capabilities.js'
import type { Manifest } from '../packages/cli/src/manifest.js'
import { renderManifestFiles } from '../packages/cli/src/render.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const run = promisify(execFile)
const makeTempDir = useTempDirs()
const biome = join(import.meta.dirname, '../node_modules/.bin/biome')

const PORT = 'src/shared/ports/rate-limit.port.ts'
const ADAPTER = 'src/shared/adapters/memory-rate-limit.adapter.ts'
const MIDDLEWARE = 'src/shared/middleware/rate-limit.middleware.ts'
const REGISTRY = 'src/middleware.generated.ts'

const manifestFor = (runtime: Manifest['runtime']): Manifest => ({
  version: 1,
  runtime,
  validation: 'zod',
  modules: {},
  capabilities: { 'rate-limit': { provider: 'memory' } },
  files: {},
})

async function makeProject(...flags: string[]) {
  const cwd = await makeTempDir()
  await runCli(['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', ...flags], {
    cwd,
  })
  return join(cwd, 'my-api')
}

const kivo = (root: string, ...args: string[]) => runCli(['kivo', ...args], { cwd: root })
const manifestOf = async (root: string) =>
  JSON.parse(await readFile(join(root, '.kivo/manifest.json'), 'utf8'))

describe('rate-limit capability', () => {
  it('is registered with a memory provider for both runtimes', () => {
    expect(capabilities['rate-limit']?.providers.memory?.runtimes).toEqual([
      'cloudflare-workers',
      'node',
    ])
  })

  it('renders port, adapter and middleware files', () => {
    const files = renderManifestFiles(manifestFor('cloudflare-workers'))

    expect(files[PORT]).toContain('export type RateLimitStore')
    expect(files[ADAPTER]).toContain('export function createMemoryRateLimitStore')
    expect(files[MIDDLEWARE]).toContain('export const LIMIT = 100')
    expect(files[MIDDLEWARE]).toContain('export const WINDOW_MS = 60_000')
    expect(files[MIDDLEWARE]).toContain('Retry-After')
  })

  it('wires the store into the middleware registry', () => {
    const registry = renderMiddlewareRegistry(manifestFor('node'))

    expect(registry).toContain('app.use(rateLimit(createMemoryRateLimitStore()))')
    expect(registry.indexOf("'./env'")).toBeLessThan(registry.indexOf('rate-limit.middleware'))
  })

  it('renders nothing extra when not installed', () => {
    const files = renderManifestFiles({ ...manifestFor('node'), capabilities: {} })

    expect(Object.keys(files)).not.toContain(PORT)
  })

  it.each(['cloudflare-workers', 'node'] as const)(
    'rendered files are byte-identical to biome format: %s',
    async (runtime) => {
      const dir = await makeTempDir()
      await writeFile(
        join(dir, 'biome.json'),
        JSON.stringify({
          formatter: { indentStyle: 'space', indentWidth: 2, lineWidth: 100 },
          javascript: { formatter: { quoteStyle: 'single', semicolons: 'asNeeded' } },
        }),
      )
      const files = renderManifestFiles(manifestFor(runtime))
      const paths: string[] = []
      for (const [index, path] of [PORT, ADAPTER, MIDDLEWARE, REGISTRY].entries()) {
        const file = join(dir, `${index}.ts`)
        await writeFile(file, files[path] as string)
        paths.push(file)
      }

      await expect(run(biome, ['format', '--config-path', dir, ...paths])).resolves.toBeDefined()
    },
  )
})

describe('rate-limit client key per runtime', () => {
  const workers = renderManifestFiles(manifestFor('cloudflare-workers'))[MIDDLEWARE] as string
  const node = renderManifestFiles(manifestFor('node'))[MIDDLEWARE] as string

  it('workers trusts only cf-connecting-ip', () => {
    expect(workers).toContain('cf-connecting-ip')
    expect(workers).not.toContain('x-forwarded-for')
    expect(workers).not.toContain('unknown')
  })

  it('node reads the socket address and gates x-forwarded-for behind trustProxy', () => {
    expect(node).toContain("from '@hono/node-server/conninfo'")
    expect(node).toContain('export const TRUST_PROXY = false')
    expect(node).toContain('x-forwarded-for')
    expect(node).not.toContain('cf-connecting-ip')
    expect(node).not.toContain('unknown')
  })

  it('both skip limiting when there is no key', () => {
    expect(workers).toContain('await next()')
    expect(node).toContain('await next()')
  })
})

describe.each(['cloudflare-workers', 'node'] as const)(
  'registry with cors, config, logger and rate-limit: %s',
  (runtime) => {
    const manifest: Manifest = {
      ...manifestFor(runtime),
      capabilities: {
        cors: { provider: 'hono' },
        config: { provider: 'zod' },
        logger: { provider: 'console' },
        'rate-limit': { provider: 'memory' },
      },
    }

    it('is byte-identical to biome format and passes organizeImports', async () => {
      const dir = await makeTempDir()
      await writeFile(
        join(dir, 'biome.json'),
        JSON.stringify({
          formatter: { indentStyle: 'space', indentWidth: 2, lineWidth: 100 },
          javascript: { formatter: { quoteStyle: 'single', semicolons: 'asNeeded' } },
          linter: { enabled: false },
          assist: { actions: { source: { organizeImports: 'on' } } },
        }),
      )
      const file = join(dir, 'middleware.ts')
      const rendered = renderMiddlewareRegistry(manifest)
      await writeFile(file, rendered)

      await expect(run(biome, ['check', '--config-path', dir, file])).resolves.toBeDefined()
      expect(rendered.indexOf('app.use(requestLogger(')).toBeLessThan(
        rendered.indexOf('app.use(corsMiddleware)'),
      )
      expect(rendered.indexOf('app.use(corsMiddleware)')).toBeLessThan(
        rendered.indexOf('app.use(rateLimit('),
      )
    })
  },
)

describe('memory rate-limit adapter', () => {
  async function load() {
    const dir = await makeTempDir()
    const files = renderManifestFiles(manifestFor('node'))
    await mkdir(join(dir, 'ports'))
    await writeFile(join(dir, 'ports/rate-limit.port.ts'), files[PORT] as string)
    await writeFile(join(dir, 'adapter.ts'), files[ADAPTER] as string)
    return (await import(join(dir, 'adapter.ts'))) as {
      createMemoryRateLimitStore: (options?: { now?: () => number; maxKeys?: number }) => {
        hit(key: string, windowMs: number): Promise<{ count: number; resetAt: number }>
      }
    }
  }

  it('counts within a window and resets after it', async () => {
    const { createMemoryRateLimitStore } = await load()
    let now = 1000
    const store = createMemoryRateLimitStore({ now: () => now })

    expect(await store.hit('a', 100)).toEqual({ count: 1, resetAt: 1100 })
    expect((await store.hit('a', 100)).count).toBe(2)
    now = 1100
    expect(await store.hit('a', 100)).toEqual({ count: 1, resetAt: 1200 })
  })

  it('stays bounded by evicting the oldest live key', async () => {
    const { createMemoryRateLimitStore } = await load()
    const store = createMemoryRateLimitStore({ now: () => 0, maxKeys: 3 })
    for (const key of ['a', 'b', 'c', 'd', 'e']) await store.hit(key, 1000)

    expect((await store.hit('e', 1000)).count).toBe(2)
    expect((await store.hit('d', 1000)).count).toBe(2)
    expect((await store.hit('a', 1000)).count).toBe(1)
  })

  it('drops expired keys before evicting live ones', async () => {
    const { createMemoryRateLimitStore } = await load()
    let now = 0
    const store = createMemoryRateLimitStore({ now: () => now, maxKeys: 2 })
    await store.hit('old', 10)
    now = 5
    await store.hit('live', 1000)
    now = 20
    await store.hit('new', 1000)

    expect((await store.hit('live', 1000)).count).toBe(2)
  })
})

describe.each(['cloudflare-workers', 'node'] as const)('kivo add rate-limit (%s)', (runtime) => {
  const create = () => makeProject(...(runtime === 'node' ? ['--runtime', 'node'] : []))

  it('creates the files and records the capability', async () => {
    const root = await create()

    const result = await kivo(root, 'add', 'rate-limit', '--provider', 'memory')

    expect(result.code).toBe(0)
    for (const path of [PORT, ADAPTER, MIDDLEWARE]) {
      expect(result.stdout).toContain(`create ${path}`)
      expect(await readFile(join(root, path), 'utf8')).toBeTruthy()
    }
    expect(await readFile(join(root, REGISTRY), 'utf8')).toContain('rateLimit(')
    const manifest = await manifestOf(root)
    expect(manifest.capabilities).toEqual({ 'rate-limit': { provider: 'memory' } })
    expect(Object.keys(manifest.files)).toEqual(expect.arrayContaining([PORT, ADAPTER, MIDDLEWARE]))
  })

  it('--dry-run writes nothing', async () => {
    const root = await create()

    const result = await kivo(root, 'add', 'rate-limit', '--provider', 'memory', '--dry-run')

    expect(result.code).toBe(0)
    expect(result.stdout).toContain(`create ${MIDDLEWARE}`)
    expect((await manifestOf(root)).capabilities).toEqual({})
  })

  it('rerun changes nothing and an edited middleware conflicts', async () => {
    const root = await create()
    await kivo(root, 'add', 'rate-limit', '--provider', 'memory')

    const rerun = await kivo(root, 'add', 'rate-limit', '--provider', 'memory')
    expect(rerun.code).toBe(0)
    expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)

    const path = join(root, MIDDLEWARE)
    await writeFile(path, (await readFile(path, 'utf8')).replace('LIMIT = 100', 'LIMIT = 5'))
    const edited = await kivo(root, 'add', 'rate-limit', '--provider', 'memory')
    expect(edited.code).toBe(3)
  })
})

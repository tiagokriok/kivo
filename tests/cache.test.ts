import { execFile } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { capabilities } from '../packages/cli/src/capabilities.js'
import type { Manifest } from '../packages/cli/src/manifest.js'
import { renderManifestFiles } from '../packages/cli/src/render.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const run = promisify(execFile)
const makeTempDir = useTempDirs()
const biome = join(import.meta.dirname, '../node_modules/.bin/biome')

const PORT = 'src/shared/ports/cache.port.ts'
const ADAPTER = 'src/shared/adapters/memory-cache.adapter.ts'
const CLIENT = 'src/shared/cache/client.ts'
const TEST = 'src/shared/adapters/memory-cache.adapter.test.ts'
const PATHS = [PORT, ADAPTER, CLIENT, TEST]

const manifestFor = (runtime: Manifest['runtime']): Manifest => ({
  version: 1,
  runtime,
  validation: 'zod',
  modules: {},
  capabilities: { cache: { provider: 'memory' } },
  jobs: [],
  schedules: [],
  listeners: [],
  httpClients: [],
  websockets: [],
  mcpTools: [],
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

describe('cache capability', () => {
  it('is registered with a memory provider for both runtimes', () => {
    expect(capabilities.cache?.providers.memory?.runtimes).toEqual(['cloudflare-workers', 'node'])
  })

  it('renders port, adapter, client and test files', () => {
    const files = renderManifestFiles(manifestFor('node'))

    expect(Object.keys(files)).toEqual(expect.arrayContaining(PATHS))
  })

  it('renders nothing when not installed', () => {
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
          linter: { enabled: false },
          assist: { actions: { source: { organizeImports: 'on' } } },
        }),
      )
      const files = renderManifestFiles(manifestFor(runtime))
      const paths: string[] = []
      for (const [index, path] of PATHS.entries()) {
        const file = join(dir, `${index}.ts`)
        await writeFile(file, files[path] as string)
        paths.push(file)
      }

      await expect(run(biome, ['check', '--config-path', dir, ...paths])).resolves.toBeDefined()
    },
  )
})

describe('memory cache adapter', () => {
  async function load() {
    const dir = await makeTempDir()
    const files = renderManifestFiles(manifestFor('node'))
    await mkdir(join(dir, 'ports'))
    await writeFile(join(dir, 'ports/cache.port.ts'), files[PORT] as string)
    await writeFile(join(dir, 'adapter.ts'), files[ADAPTER] as string)
    return (await import(join(dir, 'adapter.ts'))) as {
      createMemoryCache: (options?: { now?: () => number; maxEntries?: number }) => {
        get(key: string): Promise<unknown>
        set(key: string, value: unknown, options?: { ttlSeconds?: number }): Promise<void>
        delete(key: string): Promise<void>
      }
    }
  }

  it('round-trips JSON values as copies', async () => {
    const { createMemoryCache } = await load()
    const cache = createMemoryCache()
    const value = { a: [1, { b: null }] }
    await cache.set('k', value)
    value.a.push(2)

    expect(await cache.get('k')).toEqual({ a: [1, { b: null }] })
    expect(await cache.get('missing')).toBeUndefined()
  })

  it('honours ttl with a pinned clock and keeps entries without one', async () => {
    const { createMemoryCache } = await load()
    let now = 5_000
    const cache = createMemoryCache({ now: () => now })
    await cache.set('short', 1, { ttlSeconds: 2 })
    await cache.set('long', 2)

    now = 6_999
    expect(await cache.get('short')).toBe(1)
    now = 7_000
    expect(await cache.get('short')).toBeUndefined()
    expect(await cache.get('long')).toBe(2)
  })

  it('overwrite resets the ttl, delete removes', async () => {
    const { createMemoryCache } = await load()
    let now = 0
    const cache = createMemoryCache({ now: () => now })
    await cache.set('k', 1, { ttlSeconds: 1 })
    now = 900
    await cache.set('k', 2, { ttlSeconds: 1 })
    now = 1_500
    expect(await cache.get('k')).toBe(2)
    await cache.delete('k')
    expect(await cache.get('k')).toBeUndefined()
  })

  it('rejects invalid ttl and unserializable values', async () => {
    const { createMemoryCache } = await load()
    const cache = createMemoryCache()

    await expect(cache.set('k', 1, { ttlSeconds: 0 })).rejects.toThrow(RangeError)
    await expect(cache.set('k', 1, { ttlSeconds: Number.NaN })).rejects.toThrow(RangeError)
    await expect(cache.set('k', undefined)).rejects.toThrow(TypeError)
  })

  it('stays bounded, dropping expired entries before live ones', async () => {
    const { createMemoryCache } = await load()
    let now = 0
    const cache = createMemoryCache({ now: () => now, maxEntries: 2 })
    await cache.set('old', 1, { ttlSeconds: 1 })
    await cache.set('live', 2)
    now = 2_000
    await cache.set('new', 3)

    expect(await cache.get('live')).toBe(2)
    expect(await cache.get('new')).toBe(3)

    await cache.set('newer', 4)
    expect(await cache.get('live')).toBeUndefined()
    expect(await cache.get('newer')).toBe(4)
  })
})

describe.each(['cloudflare-workers', 'node'] as const)('kivo add cache (%s)', (runtime) => {
  const create = () => makeProject(...(runtime === 'node' ? ['--runtime', 'node'] : []))

  it('creates the files and records the capability', async () => {
    const root = await create()

    const result = await kivo(root, 'add', 'cache', '--provider', 'memory')

    expect(result.code).toBe(0)
    for (const path of PATHS) {
      expect(result.stdout).toContain(`create ${path}`)
      expect(await readFile(join(root, path), 'utf8')).toBeTruthy()
    }
    const manifest = JSON.parse(await readFile(join(root, '.kivo/manifest.json'), 'utf8'))
    expect(manifest.capabilities).toEqual({ cache: { provider: 'memory' } })
  })

  it('rerun changes nothing', async () => {
    const root = await create()
    await kivo(root, 'add', 'cache', '--provider', 'memory')

    const rerun = await kivo(root, 'add', 'cache', '--provider', 'memory')

    expect(rerun.code).toBe(0)
    expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)
  })
})

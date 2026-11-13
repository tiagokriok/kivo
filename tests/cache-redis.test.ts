import { execFile } from 'node:child_process'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { capabilities } from '../packages/cli/src/capabilities.js'
import type { Manifest } from '../packages/cli/src/manifest.js'
import { renderManifestFiles } from '../packages/cli/src/render.js'
import { versions } from '../packages/cli/src/versions.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const run = promisify(execFile)
const makeTempDir = useTempDirs()
const biome = join(import.meta.dirname, '../node_modules/.bin/biome')

const PORT = 'src/shared/ports/cache.port.ts'
const ADAPTER = 'src/shared/adapters/redis-cache.adapter.ts'
const CLIENT = 'src/shared/cache/client.ts'
const TEST = 'src/shared/adapters/redis-cache.adapter.test.ts'
const MEMORY_ADAPTER = 'src/shared/adapters/memory-cache.adapter.ts'
const CONFIG = 'src/config.ts'
const PATHS = [PORT, ADAPTER, CLIENT, TEST]

const manifestFor = (provider: string): Manifest => ({
  version: 1,
  runtime: 'node',
  validation: 'zod',
  modules: {},
  capabilities: { config: { provider: 'zod' }, cache: { provider } },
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
const exists = (root: string, path: string) =>
  access(join(root, path)).then(
    () => true,
    () => false,
  )
const manifestOf = async (root: string) =>
  JSON.parse(await readFile(join(root, '.kivo/manifest.json'), 'utf8'))

const fakeRedis = () => {
  const store = new Map<string, string>()
  const sets: unknown[][] = []
  return {
    store,
    sets,
    async get(key: string) {
      return store.get(key) ?? null
    },
    async set(key: string, value: string, ...args: unknown[]) {
      sets.push([key, value, ...args])
      store.set(key, value)
      return 'OK'
    },
    async del(key: string) {
      return store.delete(key) ? 1 : 0
    },
  }
}

async function loadAdapter() {
  const dir = await makeTempDir()
  const files = renderManifestFiles(manifestFor('redis'))
  await mkdir(join(dir, 'ports'))
  await writeFile(join(dir, 'ports/cache.port.ts'), files[PORT] as string)
  await writeFile(join(dir, 'adapter.ts'), files[ADAPTER] as string)
  return (await import(join(dir, 'adapter.ts'))) as {
    createRedisCache: (redis: ReturnType<typeof fakeRedis>) => {
      get(key: string): Promise<unknown>
      set(key: string, value: unknown, options?: { ttlSeconds?: number }): Promise<void>
      delete(key: string): Promise<void>
    }
  }
}

describe('cache redis capability', () => {
  it('is registered as a node-only provider requiring config with ioredis pinned', () => {
    const redis = capabilities.cache?.providers.redis

    expect(redis?.runtimes).toEqual(['node'])
    expect(redis?.requires?.capabilities).toEqual(['config'])
    expect(redis?.dependencies).toEqual([`ioredis@${versions.ioredis}`])
  })

  it('renders port, redis adapter, client and test, without the memory adapter', () => {
    const files = renderManifestFiles(manifestFor('redis'))

    expect(Object.keys(files)).toEqual(expect.arrayContaining(PATHS))
    expect(Object.keys(files)).not.toContain(MEMORY_ADAPTER)
  })

  it('rendered files are byte-identical to biome format', async () => {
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
    const files = renderManifestFiles(manifestFor('redis'))
    const paths: string[] = []
    for (const [index, path] of [ADAPTER, CLIENT, TEST, CONFIG].entries()) {
      const file = join(dir, `${index}.ts`)
      await writeFile(file, files[path] as string)
      paths.push(file)
    }

    await expect(run(biome, ['check', '--config-path', dir, ...paths])).resolves.toBeDefined()
  })
})

describe('redis cache adapter', () => {
  it('round-trips JSON values and returns undefined for a missing key', async () => {
    const { createRedisCache } = await loadAdapter()
    const cache = createRedisCache(fakeRedis())
    await cache.set('k', { a: [1, { b: null }] })
    await cache.set('nil', null)

    expect(await cache.get('k')).toEqual({ a: [1, { b: null }] })
    expect(await cache.get('nil')).toBeNull()
    expect(await cache.get('missing')).toBeUndefined()
  })

  it('delegates expiry to redis in milliseconds and omits it without a ttl', async () => {
    const { createRedisCache } = await loadAdapter()
    const redis = fakeRedis()
    const cache = createRedisCache(redis)
    await cache.set('short', 1, { ttlSeconds: 0.5 })
    await cache.set('long', 2, { ttlSeconds: 90 })
    await cache.set('forever', 3)

    expect(redis.sets[0]).toEqual(['short', '{"v":1}', 'PX', 500])
    expect(redis.sets[1]).toEqual(['long', '{"v":2}', 'PX', 90_000])
    expect(redis.sets[2]).toEqual(['forever', '{"v":3}'])
  })

  it('deletes entries', async () => {
    const { createRedisCache } = await loadAdapter()
    const cache = createRedisCache(fakeRedis())
    await cache.set('a', 1)
    await cache.delete('a')

    expect(await cache.get('a')).toBeUndefined()
  })

  it('rejects invalid ttl and unserializable values before writing', async () => {
    const { createRedisCache } = await loadAdapter()
    const redis = fakeRedis()
    const cache = createRedisCache(redis)

    await expect(cache.set('k', 1, { ttlSeconds: 0 })).rejects.toThrow(RangeError)
    await expect(cache.set('k', 1, { ttlSeconds: Number.NaN })).rejects.toThrow(RangeError)
    await expect(cache.set('k', undefined)).rejects.toThrow(TypeError)
    expect(redis.store.size).toBe(0)
  })

  it('treats a foreign or corrupt entry as a miss', async () => {
    const { createRedisCache } = await loadAdapter()
    const redis = fakeRedis()
    const cache = createRedisCache(redis)
    redis.store.set('raw', 'not json')
    redis.store.set('shape', '{"x":1}')

    expect(await cache.get('raw')).toBeUndefined()
    expect(await cache.get('shape')).toBeUndefined()
  })
})

describe('kivo add cache --provider redis', () => {
  it('requires config', async () => {
    const root = await makeProject('--runtime', 'node')

    const result = await kivo(root, 'add', 'cache', '--provider', 'redis')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('cache requires config. Run: kivo add config --provider zod')
  })

  it('is not offered on workers', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'cache', '--provider', 'redis')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('not supported on runtime cloudflare-workers')
  })

  it('generates files, config key and hints on node, a no-op on rerun', async () => {
    const root = await makeProject('--runtime', 'node')
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'cache', '--provider', 'redis')

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('added cache (redis)')
    expect(result.stdout).toContain(`update ${CONFIG}`)
    for (const path of PATHS) expect(await exists(root, path)).toBe(true)
    expect((await manifestOf(root)).capabilities.cache).toEqual({ provider: 'redis' })
    const rerun = await kivo(root, 'add', 'cache', '--provider', 'redis')
    expect(rerun.code).toBe(0)
    expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)
  })

  it('swaps memory to redis through the plan and back', async () => {
    const root = await makeProject('--runtime', 'node')
    await kivo(root, 'add', 'config', '--provider', 'zod')
    await kivo(root, 'add', 'cache', '--provider', 'memory')

    const swapped = await kivo(root, 'add', 'cache', '--provider', 'redis')

    expect(swapped.code, swapped.stderr).toBe(0)
    expect(swapped.stdout).toContain('swapped cache from memory to redis')
    expect(await exists(root, ADAPTER)).toBe(true)
    expect(await exists(root, MEMORY_ADAPTER)).toBe(false)

    const back = await kivo(root, 'add', 'cache', '--provider', 'memory')
    expect(back.code, back.stderr).toBe(0)
    expect(await exists(root, MEMORY_ADAPTER)).toBe(true)
    expect(await exists(root, ADAPTER)).toBe(false)
    expect(back.stdout).toContain(`update ${CONFIG}`)
    expect((await manifestOf(root)).capabilities.cache).toEqual({ provider: 'memory' })
  })

  it('set runtime workers warns and points at kv', async () => {
    const root = await makeProject('--runtime', 'node')
    await kivo(root, 'add', 'config', '--provider', 'zod')
    await kivo(root, 'add', 'cache', '--provider', 'redis')

    const result = await kivo(root, 'set', 'runtime', 'cloudflare-workers', '--dry-run')

    expect(result.stdout + result.stderr).toContain(
      'cache provider "redis" does not support cloudflare-workers. Switch with: kivo add cache --provider kv',
    )
  })

  it('set runtime node from kv suggests redis', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')
    await kivo(root, 'add', 'cache', '--provider', 'kv')

    const result = await kivo(root, 'set', 'runtime', 'node', '--dry-run')

    expect(result.stdout + result.stderr).toContain(
      'cache provider "kv" does not support node. Switch with: kivo add cache --provider redis',
    )
  })
})

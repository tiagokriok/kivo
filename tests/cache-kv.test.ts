import { execFile } from 'node:child_process'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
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
const ADAPTER = 'src/shared/adapters/kv-cache.adapter.ts'
const CLIENT = 'src/shared/cache/client.ts'
const TEST = 'src/shared/adapters/kv-cache.adapter.test.ts'
const MEMORY_ADAPTER = 'src/shared/adapters/memory-cache.adapter.ts'
const PATHS = [PORT, ADAPTER, CLIENT, TEST]

const manifestFor = (provider: string): Manifest => ({
  version: 1,
  runtime: 'cloudflare-workers',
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
const read = (root: string, path: string) => readFile(join(root, path), 'utf8')

type Put = { value: string; options?: { expirationTtl?: number } }
const fakeKv = () => {
  const store = new Map<string, Put>()
  return {
    store,
    async get(key: string) {
      return store.get(key)?.value ?? null
    },
    async put(key: string, value: string, options?: { expirationTtl?: number }) {
      store.set(key, { value, options })
    },
    async delete(key: string) {
      store.delete(key)
    },
  }
}

async function loadAdapter() {
  const dir = await makeTempDir()
  const files = renderManifestFiles(manifestFor('kv'))
  await mkdir(join(dir, 'ports'))
  await writeFile(join(dir, 'ports/cache.port.ts'), files[PORT] as string)
  await writeFile(join(dir, 'adapter.ts'), files[ADAPTER] as string)
  return (await import(join(dir, 'adapter.ts'))) as {
    createKvCache: (
      kv: ReturnType<typeof fakeKv>,
      options?: { now?: () => number },
    ) => {
      get(key: string): Promise<unknown>
      set(key: string, value: unknown, options?: { ttlSeconds?: number }): Promise<void>
      delete(key: string): Promise<void>
    }
  }
}

describe('cache kv capability', () => {
  it('is registered as a workers-only provider', () => {
    expect(capabilities.cache?.providers.kv?.runtimes).toEqual(['cloudflare-workers'])
    expect(capabilities.cache?.providers.kv?.requires?.capabilities).toEqual(['config'])
  })

  it('renders port, kv adapter, client and test, without the memory adapter', () => {
    const files = renderManifestFiles(manifestFor('kv'))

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
    const files = renderManifestFiles(manifestFor('kv'))
    const paths: string[] = []
    for (const [index, path] of [ADAPTER, CLIENT, TEST].entries()) {
      const file = join(dir, `${index}.ts`)
      await writeFile(file, files[path] as string)
      paths.push(file)
    }

    await expect(run(biome, ['check', '--config-path', dir, ...paths])).resolves.toBeDefined()
  })
})

describe('kv cache adapter', () => {
  it('round-trips JSON values and returns undefined for a missing key', async () => {
    const { createKvCache } = await loadAdapter()
    const cache = createKvCache(fakeKv())
    await cache.set('k', { a: [1, { b: null }] })
    await cache.set('nil', null)

    expect(await cache.get('k')).toEqual({ a: [1, { b: null }] })
    expect(await cache.get('nil')).toBeNull()
    expect(await cache.get('missing')).toBeUndefined()
  })

  it('honours sub-minute ttl on a pinned clock while KV keeps the key for its 60s minimum', async () => {
    const { createKvCache } = await loadAdapter()
    const kv = fakeKv()
    let now = 5_000
    const cache = createKvCache(kv, { now: () => now })
    await cache.set('short', 1, { ttlSeconds: 2 })
    await cache.set('long', 2, { ttlSeconds: 90.2 })
    await cache.set('forever', 3)

    expect(kv.store.get('short')?.options?.expirationTtl).toBe(60)
    expect(kv.store.get('long')?.options?.expirationTtl).toBe(91)
    expect(kv.store.get('forever')?.options).toBeUndefined()
    now = 6_999
    expect(await cache.get('short')).toBe(1)
    now = 7_000
    expect(await cache.get('short')).toBeUndefined()
    expect(await cache.get('long')).toBe(2)
    now = Number.MAX_SAFE_INTEGER
    expect(await cache.get('forever')).toBe(3)
  })

  it('overwrite resets the ttl and delete removes', async () => {
    const { createKvCache } = await loadAdapter()
    let now = 0
    const cache = createKvCache(fakeKv(), { now: () => now })
    await cache.set('k', 1, { ttlSeconds: 1 })
    now = 900
    await cache.set('k', 2, { ttlSeconds: 1 })
    now = 1_500
    expect(await cache.get('k')).toBe(2)
    await cache.delete('k')
    expect(await cache.get('k')).toBeUndefined()
  })

  it('rejects invalid ttl and unserializable values before writing', async () => {
    const { createKvCache } = await loadAdapter()
    const kv = fakeKv()
    const cache = createKvCache(kv)

    await expect(cache.set('k', 1, { ttlSeconds: 0 })).rejects.toThrow(RangeError)
    await expect(cache.set('k', 1, { ttlSeconds: Number.NaN })).rejects.toThrow(RangeError)
    await expect(cache.set('k', undefined)).rejects.toThrow(TypeError)
    expect(kv.store.size).toBe(0)
  })

  it('rejects keys over the KV 512 byte limit and empty keys', async () => {
    const { createKvCache } = await loadAdapter()
    const kv = fakeKv()
    const cache = createKvCache(kv)

    await expect(cache.set('é'.repeat(257), 1)).rejects.toThrow(RangeError)
    await expect(cache.get('a'.repeat(513))).rejects.toThrow(RangeError)
    await expect(cache.delete('')).rejects.toThrow(RangeError)
    await cache.set('é'.repeat(256), 1)
    expect(await cache.get('é'.repeat(256))).toBe(1)
  })

  it('treats a foreign or corrupt entry as a miss', async () => {
    const { createKvCache } = await loadAdapter()
    const kv = fakeKv()
    const cache = createKvCache(kv)
    kv.store.set('raw', { value: 'not json' })
    kv.store.set('shape', { value: '{"x":1}' })

    expect(await cache.get('raw')).toBeUndefined()
    expect(await cache.get('shape')).toBeUndefined()
  })
})

describe('kivo add cache --provider kv', () => {
  it('requires config', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'add', 'cache', '--provider', 'kv')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('cache requires config. Run: kivo add config --provider zod')
  })

  it('is not offered on node', async () => {
    const root = await makeProject('--runtime', 'node')
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'cache', '--provider', 'kv')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('not supported on runtime node')
  })

  it('generates files, binding config and wrangler hints', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'cache', '--provider', 'kv')

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('added cache (kv)')
    expect(result.stdout).toContain('"kv_namespaces"')
    expect(result.stdout).toContain('"binding": "CACHE"')
    expect(result.stdout).toContain('60')
    for (const path of PATHS) expect(await read(root, path)).toBeTruthy()
    expect(result.stdout).toContain('update src/config.ts')
    const rerun = await kivo(root, 'add', 'cache', '--provider', 'kv')
    expect(rerun.code).toBe(0)
    expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)
  })

  it('swaps memory to kv through the plan and back', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')
    await kivo(root, 'add', 'cache', '--provider', 'memory')
    expect(await exists(root, MEMORY_ADAPTER)).toBe(true)

    const swapped = await kivo(root, 'add', 'cache', '--provider', 'kv')

    expect(swapped.code, swapped.stderr).toBe(0)
    expect(swapped.stdout).toContain('swapped cache from memory to kv')
    expect(swapped.stdout).toContain(`update ${CLIENT}`)
    expect(swapped.stdout).toContain(`create ${ADAPTER}`)
    expect(swapped.stdout).toContain(`delete ${MEMORY_ADAPTER}`)
    expect(await exists(root, ADAPTER)).toBe(true)
    expect(await exists(root, MEMORY_ADAPTER)).toBe(false)

    const back = await kivo(root, 'add', 'cache', '--provider', 'memory')
    expect(back.code, back.stderr).toBe(0)
    expect(back.stdout).toContain(`delete ${ADAPTER}`)
    expect(back.stdout).toContain('update src/config.ts')
    expect(await exists(root, MEMORY_ADAPTER)).toBe(true)
    expect(await exists(root, ADAPTER)).toBe(false)
  })

  it('set runtime node warns and suggests an alternative', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')
    await kivo(root, 'add', 'cache', '--provider', 'kv')

    const result = await kivo(root, 'set', 'runtime', 'node', '--dry-run')

    expect(result.stderr + result.stdout).toContain(
      'cache provider "kv" does not support node. Switch with: kivo add cache --provider redis',
    )
  })
})

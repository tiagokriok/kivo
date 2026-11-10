export const KV_CACHE_ADAPTER_PATH = 'src/shared/adapters/kv-cache.adapter.ts'
export const KV_CACHE_TEST_PATH = 'src/shared/adapters/kv-cache.adapter.test.ts'
export const KV_DEFAULT_BINDING = 'CACHE'

export const kvCacheAdapter =
  () => `import type { Cache, CacheSetOptions } from '../ports/cache.port'

export const KV_MIN_TTL_SECONDS = 60
export const KV_MAX_KEY_BYTES = 512

const encoder = new TextEncoder()

const checkKey = (key: string) => {
  const bytes = encoder.encode(key).length
  if (bytes === 0 || bytes > KV_MAX_KEY_BYTES) {
    throw new RangeError(\`key must be 1 to \${KV_MAX_KEY_BYTES} bytes\`)
  }
}

type Envelope = { v: unknown; e?: number }

const isEnvelope = (value: unknown): value is Envelope =>
  typeof value === 'object' &&
  value !== null &&
  'v' in value &&
  (!('e' in value) || typeof value.e === 'number')

export function createKvCache(kv: KVNamespace, options: { now?: () => number } = {}): Cache {
  const { now = () => Date.now() } = options

  const parse = (raw: string): Envelope | undefined => {
    try {
      const parsed: unknown = JSON.parse(raw)
      return isEnvelope(parsed) ? parsed : undefined
    } catch {
      return undefined
    }
  }

  const validTtl = ({ ttlSeconds }: CacheSetOptions) => {
    if (ttlSeconds === undefined) return undefined
    if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
      throw new RangeError('ttlSeconds must be a positive number')
    }
    return ttlSeconds
  }

  return {
    async get<T = unknown>(key: string) {
      checkKey(key)
      const raw = await kv.get(key, 'text')
      if (raw === null) return undefined
      const envelope = parse(raw)
      if (!envelope) return undefined
      if (envelope.e !== undefined && envelope.e <= now()) return undefined
      return envelope.v as T
    },
    async set(key, value, setOptions = {}) {
      checkKey(key)
      if (JSON.stringify(value) === undefined) {
        throw new TypeError('value is not JSON serializable')
      }
      const ttlSeconds = validTtl(setOptions)
      if (ttlSeconds === undefined) {
        await kv.put(key, JSON.stringify({ v: value }))
        return
      }
      await kv.put(key, JSON.stringify({ v: value, e: now() + ttlSeconds * 1000 }), {
        expirationTtl: Math.max(KV_MIN_TTL_SECONDS, Math.ceil(ttlSeconds)),
      })
    },
    async delete(key) {
      checkKey(key)
      await kv.delete(key)
    },
  }
}
`

export const kvCacheClientFile = () => `import { z } from 'zod'
import { getConfig } from '../../config'
import { createKvCache } from '../adapters/kv-cache.adapter'
import type { Cache } from '../ports/cache.port'

const kvSchema = z.custom<KVNamespace>(
  (value) => typeof value === 'object' && value !== null && 'get' in value && 'put' in value,
)

const caches = new WeakMap<object, Cache>()

export function getCache(env: object): Cache {
  const cached = caches.get(env)
  if (cached) return cached
  const { kvBinding } = getConfig(env)
  const binding = kvSchema.safeParse((env as Record<string, unknown>)[kvBinding])
  if (!binding.success) {
    throw new Error(
      \`KV binding "\${kvBinding}" not found. Declare it under kv_namespaces in wrangler.jsonc\`,
    )
  }
  const cache = createKvCache(binding.data)
  caches.set(env, cache)
  return cache
}
`

export const kvCacheTestFile = () => `import { describe, expect, it } from 'vitest'
import { createKvCache } from './kv-cache.adapter'

const fakeKv = () => {
  const store = new Map<string, { value: string; expirationTtl?: number }>()
  const kv = {
    get: async (key: string) => store.get(key)?.value ?? null,
    put: async (key: string, value: string, options?: { expirationTtl?: number }) => {
      store.set(key, { value, expirationTtl: options?.expirationTtl })
    },
    delete: async (key: string) => {
      store.delete(key)
    },
  }
  return { store, kv: kv as unknown as KVNamespace }
}

describe('kv cache', () => {
  it('returns JSON values and undefined for a missing key', async () => {
    const cache = createKvCache(fakeKv().kv)
    await cache.set('user', { id: 1, tags: ['a'] })

    expect(await cache.get('user')).toEqual({ id: 1, tags: ['a'] })
    expect(await cache.get('missing')).toBeUndefined()
  })

  it('expires entries after the ttl on a pinned clock', async () => {
    let now = 1_000
    const cache = createKvCache(fakeKv().kv, { now: () => now })
    await cache.set('session', 'abc', { ttlSeconds: 10 })

    now = 10_999
    expect(await cache.get('session')).toBe('abc')
    now = 11_000
    expect(await cache.get('session')).toBeUndefined()
  })

  it('asks KV for at least its 60 second minimum ttl', async () => {
    const { store, kv } = fakeKv()
    const cache = createKvCache(kv, { now: () => 0 })
    await cache.set('short', 1, { ttlSeconds: 5 })
    await cache.set('long', 1, { ttlSeconds: 120 })
    await cache.set('forever', 1)

    expect(store.get('short')?.expirationTtl).toBe(60)
    expect(store.get('long')?.expirationTtl).toBe(120)
    expect(store.get('forever')?.expirationTtl).toBeUndefined()
  })

  it('rejects keys over the KV 512 byte limit', async () => {
    const cache = createKvCache(fakeKv().kv)

    await expect(cache.set('é'.repeat(257), 1)).rejects.toThrow(RangeError)
    await expect(cache.get('')).rejects.toThrow(RangeError)
    await cache.set('é'.repeat(256), 1)
    expect(await cache.get('é'.repeat(256))).toBe(1)
  })

  it('deletes entries', async () => {
    const cache = createKvCache(fakeKv().kv)
    await cache.set('a', 1)
    await cache.delete('a')

    expect(await cache.get('a')).toBeUndefined()
  })

  it('rejects invalid ttl and unserializable values', async () => {
    const cache = createKvCache(fakeKv().kv)

    await expect(cache.set('a', 1, { ttlSeconds: 0 })).rejects.toThrow(RangeError)
    await expect(cache.set('a', undefined)).rejects.toThrow(TypeError)
  })
})
`

export const kvConfigSchema = () => `
    KV_BINDING: z.preprocess(blankToUndefined, z.string().trim().min(1).default('${KV_DEFAULT_BINDING}')),`

export const kvConfigMapping = () => `
    kvBinding: env.KV_BINDING,`

export const kvProviderHints = () => [
  `wrangler.jsonc: add "kv_namespaces": [{ "binding": "${KV_DEFAULT_BINDING}", "id": "<namespace_id>" }], create it with: wrangler kv namespace create ${KV_DEFAULT_BINDING}`,
  `the binding name is read from KV_BINDING (default ${KV_DEFAULT_BINDING}); set it under "vars" in wrangler.jsonc if you use another name`,
  'cache: KV enforces a 60 second minimum expirationTtl, so entries with a shorter ttlSeconds stay stored for 60 seconds but get() stops returning them at the requested ttl. KV is eventually consistent, writes can take up to 60 seconds to show in other locations',
]

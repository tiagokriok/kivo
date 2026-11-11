export const REDIS_CACHE_ADAPTER_PATH = 'src/shared/adapters/redis-cache.adapter.ts'
export const REDIS_CACHE_TEST_PATH = 'src/shared/adapters/redis-cache.adapter.test.ts'
export const REDIS_DEFAULT_URL = 'redis://localhost:6379'

export const redisCacheAdapter =
  () => `import type { Cache, CacheSetOptions } from '../ports/cache.port'

export type RedisClient = {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<unknown>
  set(key: string, value: string, mode: 'PX', milliseconds: number): Promise<unknown>
  del(key: string): Promise<unknown>
}

type Envelope = { v: unknown }

const isEnvelope = (value: unknown): value is Envelope =>
  typeof value === 'object' && value !== null && 'v' in value

const validTtl = ({ ttlSeconds }: CacheSetOptions) => {
  if (ttlSeconds === undefined) return undefined
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
    throw new RangeError('ttlSeconds must be a positive number')
  }
  return Math.max(1, Math.ceil(ttlSeconds * 1000))
}

export function createRedisCache(redis: RedisClient): Cache {
  return {
    async get<T = unknown>(key: string) {
      const raw = await redis.get(key)
      if (raw === null) return undefined
      try {
        const parsed: unknown = JSON.parse(raw)
        return isEnvelope(parsed) ? (parsed.v as T) : undefined
      } catch {
        return undefined
      }
    },
    async set(key, value, setOptions = {}) {
      const serialized = JSON.stringify(value)
      if (serialized === undefined) {
        throw new TypeError('value is not JSON serializable')
      }
      const json = \`{"v":\${serialized}}\`
      const milliseconds = validTtl(setOptions)
      if (milliseconds === undefined) {
        await redis.set(key, json)
        return
      }
      await redis.set(key, json, 'PX', milliseconds)
    },
    async delete(key) {
      await redis.del(key)
    },
  }
}
`

export const redisCacheClientFile = () => `import { Redis } from 'ioredis'
import { getConfig } from '../../config'
import { createRedisCache } from '../adapters/redis-cache.adapter'
import type { Cache } from '../ports/cache.port'

const caches = new WeakMap<object, Cache>()

export function getCache(env: NodeJS.ProcessEnv = process.env): Cache {
  const cached = caches.get(env)
  if (cached) return cached
  const { redisUrl } = getConfig(env)
  const client = new Redis(redisUrl ?? '${REDIS_DEFAULT_URL}', { maxRetriesPerRequest: 1 })
  client.on('error', (error) => console.error('redis cache error:', error.message))
  const cache = createRedisCache(client)
  caches.set(env, cache)
  return cache
}
`

export const redisCacheTestFile = () => `import { describe, expect, it } from 'vitest'
import { createRedisCache, type RedisClient } from './redis-cache.adapter'

const fakeRedis = () => {
  const store = new Map<string, string>()
  const expiries = new Map<string, number>()
  const redis: RedisClient = {
    get: async (key) => store.get(key) ?? null,
    set: async (key: string, value: string, _mode?: 'PX', milliseconds?: number) => {
      store.set(key, value)
      if (milliseconds === undefined) expiries.delete(key)
      else expiries.set(key, milliseconds)
      return 'OK'
    },
    del: async (key) => (store.delete(key) ? 1 : 0),
  }
  return { expiries, redis }
}

describe('redis cache', () => {
  it('returns JSON values and undefined for a missing key', async () => {
    const cache = createRedisCache(fakeRedis().redis)
    await cache.set('user', { id: 1, tags: ['a'] })

    expect(await cache.get('user')).toEqual({ id: 1, tags: ['a'] })
    expect(await cache.get('missing')).toBeUndefined()
  })

  it('hands the ttl to redis in milliseconds', async () => {
    const { expiries, redis } = fakeRedis()
    const cache = createRedisCache(redis)
    await cache.set('session', 'abc', { ttlSeconds: 10 })
    await cache.set('forever', 'abc')

    expect(expiries.get('session')).toBe(10_000)
    expect(expiries.has('forever')).toBe(false)
  })

  it('deletes entries', async () => {
    const cache = createRedisCache(fakeRedis().redis)
    await cache.set('a', 1)
    await cache.delete('a')

    expect(await cache.get('a')).toBeUndefined()
  })

  it('rejects invalid ttl and unserializable values', async () => {
    const cache = createRedisCache(fakeRedis().redis)

    await expect(cache.set('a', 1, { ttlSeconds: 0 })).rejects.toThrow(RangeError)
    await expect(cache.set('a', undefined)).rejects.toThrow(TypeError)
  })
})
`

export const redisConfigSchema = () => `
    REDIS_URL: z.preprocess(blankToUndefined, z.string().optional()),`

export const redisConfigRefine = () => `
  .superRefine((env, ctx) => {
    if (env.APP_ENV !== 'production') return
    if (!env.REDIS_URL) {
      ctx.addIssue({ code: 'custom', path: ['REDIS_URL'], message: 'required in production' })
    }
  })`

export const redisConfigMapping = () => `
    redisUrl: env.REDIS_URL,`

export const redisProviderHints = () => [
  `REDIS_URL: connection url (default ${REDIS_DEFAULT_URL} outside production), required with APP_ENV=production`,
  'cache: expiry is enforced by Redis (PX). Run a local Redis with: docker run -p 6379:6379 redis:7',
]

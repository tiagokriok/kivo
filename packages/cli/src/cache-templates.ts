export const CACHE_PORT_PATH = 'src/shared/ports/cache.port.ts'
export const MEMORY_CACHE_ADAPTER_PATH = 'src/shared/adapters/memory-cache.adapter.ts'
export const CACHE_CLIENT_PATH = 'src/shared/cache/client.ts'
export const MEMORY_CACHE_TEST_PATH = 'src/shared/adapters/memory-cache.adapter.test.ts'

export const cachePort = () => `export type CacheSetOptions = {
  ttlSeconds?: number
}

export type Cache = {
  get<T = unknown>(key: string): Promise<T | undefined>
  set(key: string, value: unknown, options?: CacheSetOptions): Promise<void>
  delete(key: string): Promise<void>
}
`

export const memoryCacheAdapter =
  () => `import type { Cache, CacheSetOptions } from '../ports/cache.port'

export const MAX_ENTRIES = 10_000

type Entry = { json: string; expiresAt: number | undefined }

export function createMemoryCache(
  options: { now?: () => number; maxEntries?: number } = {},
): Cache {
  const { now = () => Date.now(), maxEntries = MAX_ENTRIES } = options
  const entries = new Map<string, Entry>()

  const expired = (entry: Entry, current: number) =>
    entry.expiresAt !== undefined && entry.expiresAt <= current

  const sweep = (current: number) => {
    for (const [key, entry] of entries) {
      if (expired(entry, current)) entries.delete(key)
    }
  }

  const expiry = (current: number, { ttlSeconds }: CacheSetOptions) => {
    if (ttlSeconds === undefined) return undefined
    if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
      throw new RangeError('ttlSeconds must be a positive number')
    }
    return current + ttlSeconds * 1000
  }

  return {
    async get<T = unknown>(key: string) {
      const entry = entries.get(key)
      if (!entry) return undefined
      if (expired(entry, now())) {
        entries.delete(key)
        return undefined
      }
      return JSON.parse(entry.json) as T
    },
    async set(key, value, setOptions = {}) {
      const json = JSON.stringify(value)
      if (json === undefined) throw new TypeError('value is not JSON serializable')
      const current = now()
      const expiresAt = expiry(current, setOptions)
      entries.delete(key)
      if (entries.size >= maxEntries) sweep(current)
      while (entries.size >= maxEntries) {
        const oldest = entries.keys().next().value
        if (oldest === undefined) break
        entries.delete(oldest)
      }
      entries.set(key, { json, expiresAt })
    },
    async delete(key) {
      entries.delete(key)
    },
  }
}
`

export const cacheClientFile =
  () => `import { createMemoryCache } from '../adapters/memory-cache.adapter'
import type { Cache } from '../ports/cache.port'

const cache = createMemoryCache()

export function getCache(_env: object = {}): Cache {
  return cache
}
`

export const memoryCacheTestFile = () => `import { describe, expect, it } from 'vitest'
import { createMemoryCache } from './memory-cache.adapter'

describe('memory cache', () => {
  it('returns JSON values and undefined for a missing key', async () => {
    const cache = createMemoryCache()
    await cache.set('user', { id: 1, tags: ['a'] })

    expect(await cache.get('user')).toEqual({ id: 1, tags: ['a'] })
    expect(await cache.get('missing')).toBeUndefined()
  })

  it('does not share references with stored values', async () => {
    const cache = createMemoryCache()
    const value = { count: 1 }
    await cache.set('counter', value)
    value.count = 2

    expect(await cache.get('counter')).toEqual({ count: 1 })
  })

  it('expires entries after the ttl on a pinned clock', async () => {
    let now = 1_000
    const cache = createMemoryCache({ now: () => now })
    await cache.set('session', 'abc', { ttlSeconds: 10 })

    now = 10_999
    expect(await cache.get('session')).toBe('abc')
    now = 11_000
    expect(await cache.get('session')).toBeUndefined()
  })

  it('keeps entries without a ttl', async () => {
    let now = 0
    const cache = createMemoryCache({ now: () => now })
    await cache.set('forever', true)
    now = Number.MAX_SAFE_INTEGER

    expect(await cache.get('forever')).toBe(true)
  })

  it('deletes entries', async () => {
    const cache = createMemoryCache()
    await cache.set('a', 1)
    await cache.delete('a')

    expect(await cache.get('a')).toBeUndefined()
  })

  it('rejects invalid ttl and unserializable values', async () => {
    const cache = createMemoryCache()

    await expect(cache.set('a', 1, { ttlSeconds: 0 })).rejects.toThrow(RangeError)
    await expect(cache.set('a', undefined)).rejects.toThrow(TypeError)
  })

  it('stays bounded by evicting the oldest entry', async () => {
    const cache = createMemoryCache({ now: () => 0, maxEntries: 2 })
    await cache.set('a', 1)
    await cache.set('b', 2)
    await cache.set('c', 3)

    expect(await cache.get('a')).toBeUndefined()
    expect(await cache.get('b')).toBe(2)
    expect(await cache.get('c')).toBe(3)
  })
})
`

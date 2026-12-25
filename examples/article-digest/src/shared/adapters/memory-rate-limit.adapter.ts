import type { RateLimitHit, RateLimitStore } from '../ports/rate-limit.port'

export const MAX_KEYS = 10_000

export function createMemoryRateLimitStore(
  options: { now?: () => number; maxKeys?: number } = {},
): RateLimitStore {
  const { now = () => Date.now(), maxKeys = MAX_KEYS } = options
  const windows = new Map<string, RateLimitHit>()
  let nextSweepAt = 0

  const sweep = (current: number) => {
    for (const [key, window] of windows) {
      if (window.resetAt <= current) windows.delete(key)
    }
  }

  return {
    async hit(key, windowMs) {
      const current = now()
      const existing = windows.get(key)
      if (existing && existing.resetAt > current) {
        existing.count += 1
        return { ...existing }
      }
      windows.delete(key)
      if (current >= nextSweepAt) {
        sweep(current)
        nextSweepAt = current + windowMs
      }
      while (windows.size >= maxKeys) {
        const oldest = windows.keys().next().value
        if (oldest === undefined) break
        windows.delete(oldest)
      }
      const window = { count: 1, resetAt: current + windowMs }
      windows.set(key, window)
      return { ...window }
    },
  }
}

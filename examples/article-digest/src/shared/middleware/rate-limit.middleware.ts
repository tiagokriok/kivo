import type { Context, MiddlewareHandler } from 'hono'
import { getConfig } from '../../config'
import type { AppEnv } from '../../env'
import type { RateLimitStore } from '../ports/rate-limit.port'

const clientKey = (c: Context<AppEnv>) => c.req.header('cf-connecting-ip')

export function rateLimit(
  store: RateLimitStore,
  options: { limit?: number; windowMs?: number; now?: () => number } = {},
): MiddlewareHandler<AppEnv> {
  const { now = () => Date.now() } = options
  return async (c, next) => {
    const config = getConfig(c.env)
    const limit = options.limit ?? config.rateLimitMax
    const windowMs = options.windowMs ?? config.rateLimitWindowMs
    const key = clientKey(c)
    if (!key) {
      await next()
      return
    }
    const { count, resetAt } = await store.hit(key, windowMs)
    if (count > limit) {
      const retryAfter = Math.max(1, Math.ceil((resetAt - now()) / 1000))
      return c.json({ error: 'Too Many Requests' }, 429, { 'Retry-After': String(retryAfter) })
    }
    await next()
  }
}

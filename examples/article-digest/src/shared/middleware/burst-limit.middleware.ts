import type { MiddlewareHandler } from 'hono'
import type { AppEnv } from '../../env'
import { clientNetwork } from '../client-ip'

// Counted by Cloudflare per location, unlike the in-memory rate limit, which is per isolate.
export const burstLimit: MiddlewareHandler<AppEnv> = async (c, next) => {
  const { success } = await c.env.BURST_LIMITER.limit({ key: clientNetwork(c.req.raw.headers) })
  if (!success) return c.json({ error: 'Too Many Requests' }, 429, { 'Retry-After': '60' })
  await next()
}

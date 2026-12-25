import type { Manifest } from './manifest.js'

export const ORIGIN_MIDDLEWARE_PATH = 'src/shared/middleware/origin.middleware.ts'

export const originMiddlewareFile = (runtime: Manifest['runtime']) => {
  const config = runtime === 'node' ? 'getConfig()' : 'getConfig(c.env)'
  return `import type { Context, MiddlewareHandler } from 'hono'
import { getConfig } from '../../config'
import type { AppEnv } from '../../env'

const LOOPBACK = ['localhost', '127.0.0.1', '[::1]']

// Browsers always send Origin on a WebSocket upgrade and on a POST, other clients rarely do.
// Allowed: no Origin, an origin listed in CORS_ORIGINS ("*" does not count), or the host serving
// the request. Outside production that host must be loopback, because a DNS rebinding page
// reaches a local server with its own name in both Host and Origin.
export function isAllowedOrigin(c: Context<AppEnv>): boolean {
  const origin = c.req.header('origin')
  if (origin === undefined) return true
  const { appEnv, corsOrigins } = ${config}
  if (corsOrigins.includes(origin)) return true
  if (!URL.canParse(origin)) return false
  const { host, hostname } = new URL(origin)
  if (host !== new URL(c.req.url).host) return false
  return appEnv === 'production' || LOOPBACK.includes(hostname)
}

export const sameOriginOnly: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!isAllowedOrigin(c)) return c.json({ error: 'Forbidden origin' }, 403)
  await next()
}
`
}

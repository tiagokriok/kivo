import type { Manifest } from './manifest.js'

export const RATE_LIMIT_PORT_PATH = 'src/shared/ports/rate-limit.port.ts'
export const MEMORY_RATE_LIMIT_ADAPTER_PATH = 'src/shared/adapters/memory-rate-limit.adapter.ts'
export const RATE_LIMIT_MIDDLEWARE_PATH = 'src/shared/middleware/rate-limit.middleware.ts'

export const rateLimitPort = () => `export type RateLimitHit = {
  count: number
  resetAt: number
}

export type RateLimitStore = {
  hit(key: string, windowMs: number): Promise<RateLimitHit>
}
`

export const memoryRateLimitAdapter =
  () => `import type { RateLimitHit, RateLimitStore } from '../ports/rate-limit.port'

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
`

const middlewareHead = (manifest: Manifest) => {
  const node = manifest.runtime === 'node'
  const config = Boolean(manifest.capabilities.config)
  const imports = [
    node ? "import { getConnInfo } from '@hono/node-server/conninfo'" : '',
    `import type { Context, MiddlewareHandler } from 'hono'`,
    config ? "import { getConfig } from '../../config'" : '',
    "import type { AppEnv } from '../../env'",
    "import type { RateLimitStore } from '../ports/rate-limit.port'",
  ].filter(Boolean)
  const settings = config
    ? node
      ? '\nconst config = getConfig()\n'
      : ''
    : `\nexport const LIMIT = 100\nexport const WINDOW_MS = 60_000\n${node ? 'export const TRUST_PROXY = false\n' : ''}`
  return `${imports.join('\n')}\n${settings}`
}

const workersClientKey = () => `
const clientKey = (c: Context<AppEnv>) => c.req.header('cf-connecting-ip')
`

const nodeClientKey = () => `
function clientKey(c: Context<AppEnv>, trustProxy: boolean): string | undefined {
  if (trustProxy) {
    const forwarded = c.req.header('x-forwarded-for')?.split(',').at(-1)?.trim()
    if (forwarded) return forwarded
  }
  try {
    return getConnInfo(c).remote.address
  } catch {
    return undefined
  }
}
`

const workersOptionsType = '{ limit?: number; windowMs?: number; now?: () => number }'
const nodeOptionsType = `{
    limit?: number
    windowMs?: number
    now?: () => number
    trustProxy?: boolean
  }`

const optionDefaults = (manifest: Manifest) => {
  const node = manifest.runtime === 'node'
  if (manifest.capabilities.config) {
    return node
      ? `const {
    limit = config.rateLimitMax,
    windowMs = config.rateLimitWindowMs,
    now = () => Date.now(),
    trustProxy = config.trustProxy,
  } = options`
      : 'const { now = () => Date.now() } = options'
  }
  return node
    ? `const {
    limit = LIMIT,
    windowMs = WINDOW_MS,
    now = () => Date.now(),
    trustProxy = TRUST_PROXY,
  } = options`
    : 'const { limit = LIMIT, windowMs = WINDOW_MS, now = () => Date.now() } = options'
}

const workersConfigLimits = `    const config = getConfig(c.env)
    const limit = options.limit ?? config.rateLimitMax
    const windowMs = options.windowMs ?? config.rateLimitWindowMs
`

export const rateLimitMiddleware = (manifest: Manifest) => {
  const node = manifest.runtime === 'node'
  const workersConfig = !node && Boolean(manifest.capabilities.config)
  return `${middlewareHead(manifest)}${node ? nodeClientKey() : workersClientKey()}
export function rateLimit(
  store: RateLimitStore,
  options: ${node ? nodeOptionsType : workersOptionsType} = {},
): MiddlewareHandler<AppEnv> {
  ${optionDefaults(manifest)}
  return async (c, next) => {
${workersConfig ? workersConfigLimits : ''}    const key = clientKey(c${node ? ', trustProxy' : ''})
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
`
}

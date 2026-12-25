import type { Hono } from 'hono'
import type { AppEnv } from './env'
import { createConsoleLogger } from './shared/adapters/console-logger.adapter'
import { createMemoryRateLimitStore } from './shared/adapters/memory-rate-limit.adapter'
import { betterAuthHandler, betterAuthSession } from './shared/auth/better-auth.middleware'
import { requestLogger } from './shared/middleware/logger.middleware'
import { rateLimit } from './shared/middleware/rate-limit.middleware'

export function applyMiddleware<T extends Hono<AppEnv>>(app: T): T {
  app.use(requestLogger(createConsoleLogger()))
  app.use(betterAuthSession)
  app.use(rateLimit(createMemoryRateLimitStore()))
  app.on(['GET', 'POST'], '/api/auth/*', betterAuthHandler)
  return app
}

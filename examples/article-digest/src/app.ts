import { Hono } from 'hono'
import type { AppEnv } from './env'
import { applyMiddleware } from './middleware.generated'
import { modules } from './modules.generated'

export const app = applyMiddleware(new Hono<AppEnv>())
  .route('/', modules)
  .get('/health', (c) => c.json({ status: 'ok' }))

export type AppType = typeof app

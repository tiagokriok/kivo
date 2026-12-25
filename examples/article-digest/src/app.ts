import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import type { AppEnv } from './env'
import { applyMiddleware } from './middleware.generated'
import { modules } from './modules.generated'
import { burstLimit } from './shared/middleware/burst-limit.middleware'

const MAX_BODY_BYTES = 8 * 1024

// First in line, so a flood of guests, links or large bodies never reaches the database.
const guarded = new Hono<AppEnv>()
guarded.on('POST', ['/articles', '/api/auth/*'], burstLimit, bodyLimit({ maxSize: MAX_BODY_BYTES }))

export const app = applyMiddleware(guarded)
  .route('/', modules)
  .get('/health', (c) => c.json({ status: 'ok' }))

export type AppType = typeof app

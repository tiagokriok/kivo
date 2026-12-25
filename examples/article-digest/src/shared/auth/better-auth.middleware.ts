import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { anonymous } from 'better-auth/plugins/anonymous'
import { bearer } from 'better-auth/plugins/bearer'
import type { Context, MiddlewareHandler } from 'hono'
import { type Config, getConfig } from '../../config'
import type { AppEnv } from '../../env'
import { createDb, type Db } from '../db/client'
import * as schema from './auth.schema'
import type { AuthUser } from './auth-user'

const createAuth = (db: Db, config: Config) =>
  betterAuth({
    database: drizzleAdapter(db, { provider: 'sqlite', schema }),
    secret: config.betterAuthSecret,
    baseURL: config.betterAuthUrl,
    // Visitors get a guest session: no sign-up form, no email or password to keep.
    // Guest sign-in is limited per IP by burstLimit, and no IP is stored with the session.
    rateLimit: { enabled: false },
    advanced: { ipAddress: { disableIpTracking: true } },
    // A guest has no profile to edit.
    disabledPaths: ['/update-user'],
    plugins: [bearer(), anonymous()],
  })

type Auth = ReturnType<typeof createAuth>

const cache = new WeakMap<object, Auth>()

const authFor = (c: Context<AppEnv>) => {
  const env = c.env as object
  const cached = cache.get(env)
  if (cached) return cached
  const created = createAuth(createDb(env), getConfig(env))
  cache.set(env, created)
  return created
}

const hasCredentials = (headers: Headers) => headers.has('cookie') || headers.has('authorization')

export const betterAuthSession: MiddlewareHandler<AppEnv> = async (c, next) => {
  const { headers } = c.req.raw
  const session = hasCredentials(headers) ? await authFor(c).api.getSession({ headers }) : null
  const user: AuthUser | null = session
    ? { id: session.user.id, email: session.user.email, name: session.user.name }
    : null
  c.set('user', user)
  await next()
}

export const betterAuthHandler = (c: Context<AppEnv>) => authFor(c).handler(c.req.raw)

import type { Manifest } from './manifest.js'

export const AUTH_USER_PATH = 'src/shared/auth/auth-user.ts'
export const REQUIRE_AUTH_PATH = 'src/shared/middleware/require-auth.middleware.ts'
export const CLERK_AUTH_PATH = 'src/shared/auth/clerk-auth.middleware.ts'

export const authUserFile = () => `export type AuthUser = {
  id: string
  email?: string
  name?: string
}
`

export const requireAuthFile = () => `import type { MiddlewareHandler } from 'hono'
import type { AppEnv } from '../../env'

export const requireAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!c.get('user')) return c.json({ error: 'Unauthorized' }, 401)
  await next()
}
`

export const clerkAuthFile = (manifest: Manifest) => {
  const node = manifest.runtime === 'node'
  const wiring = node
    ? `const config = getConfig()
const clerk = configured(config) ? createClerk(config) : undefined

export const clerkAuth: MiddlewareHandler<AppEnv> = (c, next) => resolveUser(clerk, c, next)
`
    : `const cache = new WeakMap<Config, MiddlewareHandler>()

const clerkFor = (config: Config) => {
  if (!configured(config)) return undefined
  const cached = cache.get(config)
  if (cached) return cached
  const created = createClerk(config)
  cache.set(config, created)
  return created
}

export const clerkAuth: MiddlewareHandler<AppEnv> = (c, next) =>
  resolveUser(clerkFor(getConfig(c.env)), c, next)
`
  return `import { clerkMiddleware, getAuth } from '@clerk/hono'
import type { Context, MiddlewareHandler, Next } from 'hono'
import { type Config, getConfig } from '../../config'
import type { AppEnv } from '../../env'
import type { AuthUser } from './auth-user'

const claim = (claims: object | null | undefined, key: string) => {
  const value = (claims as Record<string, unknown> | null | undefined)?.[key]
  return typeof value === 'string' ? value : undefined
}

const configured = (config: Config) => Boolean(config.clerkSecretKey && config.clerkPublishableKey)

const createClerk = (config: Config) =>
  clerkMiddleware({
    secretKey: config.clerkSecretKey,
    publishableKey: config.clerkPublishableKey,
    jwtKey: config.clerkJwtKey,
    authorizedParties: config.clerkAuthorizedParties,
  })

const resolveUser = (clerk: MiddlewareHandler | undefined, c: Context<AppEnv>, next: Next) => {
  if (!clerk) {
    c.set('user', null)
    return next()
  }
  return clerk(c, async () => {
    const { userId, sessionClaims } = getAuth(c)
    const email = claim(sessionClaims, 'email')
    const name = claim(sessionClaims, 'name')
    const user: AuthUser | null = userId
      ? { id: userId, ...(email ? { email } : {}), ...(name ? { name } : {}) }
      : null
    c.set('user', user)
    await next()
  })
}

${wiring}`
}

export const clerkConfigSchema = () => `
    CLERK_SECRET_KEY: z.preprocess(blankToUndefined, z.string().optional()),
    CLERK_PUBLISHABLE_KEY: z.preprocess(blankToUndefined, z.string().optional()),
    CLERK_JWT_KEY: z.preprocess(blankToUndefined, z.string().optional()),
    CLERK_AUTHORIZED_PARTIES: z
      .preprocess(blankToUndefined, z.string().optional())
      .transform((value) => {
        const parties = value
          ?.split(',')
          .map((party) => party.trim())
          .filter((party) => party !== '')
        return parties?.length ? parties : undefined
      }),`

export const clerkConfigRefine = () => `
  .superRefine((env, ctx) => {
    if (env.APP_ENV !== 'production') return
    for (const key of ['CLERK_SECRET_KEY', 'CLERK_PUBLISHABLE_KEY'] as const) {
      if (!env[key])
        ctx.addIssue({ code: 'custom', path: [key], message: 'required in production' })
    }
  })`

export const clerkConfigMapping = () => `
    clerkSecretKey: env.CLERK_SECRET_KEY,
    clerkPublishableKey: env.CLERK_PUBLISHABLE_KEY,
    clerkJwtKey: env.CLERK_JWT_KEY,
    clerkAuthorizedParties: env.CLERK_AUTHORIZED_PARTIES,`

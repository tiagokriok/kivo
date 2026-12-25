import type { Manifest } from './manifest.js'

export const WORKOS_AUTH_PATH = 'src/shared/auth/workos-auth.middleware.ts'

export const workosAuthFile = (manifest: Manifest) => {
  const node = manifest.runtime === 'node'
  const wiring = node
    ? `const verifier = createVerifier(getConfig())

export const workosAuth: MiddlewareHandler<AppEnv> = (c, next) => resolveUser(verifier, c, next)
`
    : `const cache = new WeakMap<Config, Verifier>()

const verifierFor = (config: Config) => {
  const cached = cache.get(config)
  if (cached) return cached
  const created = createVerifier(config)
  if (created) cache.set(config, created)
  return created
}

export const workosAuth: MiddlewareHandler<AppEnv> = (c, next) =>
  resolveUser(verifierFor(getConfig(c.env)), c, next)
`
  return `import type { Context, MiddlewareHandler, Next } from 'hono'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { type Config, getConfig } from '../../config'
import type { AppEnv } from '../../env'
import type { AuthUser } from './auth-user'

type Verifier = (token: string) => Promise<AuthUser | null>

const claim = (claims: Record<string, unknown>, key: string) => {
  const value = claims[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

const bearerToken = (header: string | undefined) => {
  const [scheme, token] = header?.split(' ') ?? []
  return scheme?.toLowerCase() === 'bearer' ? token : undefined
}

const createVerifier = (config: Config): Verifier | undefined => {
  if (!config.workosClientId) return undefined
  const jwks = createRemoteJWKSet(
    new URL(config.workosJwksUrl ?? \`https://api.workos.com/sso/jwks/\${config.workosClientId}\`),
  )
  const issuer = config.workosIssuer ? { issuer: config.workosIssuer } : {}
  return async (token) => {
    try {
      const { payload } = await jwtVerify(token, jwks, {
        algorithms: ['RS256'],
        requiredClaims: ['exp', 'sub'],
        ...issuer,
      })
      if (payload.client_id !== config.workosClientId) return null
      const id = claim(payload, 'sub')
      if (!id) return null
      const email = claim(payload, 'email')
      const name = claim(payload, 'name')
      return { id, ...(email ? { email } : {}), ...(name ? { name } : {}) }
    } catch {
      return null
    }
  }
}

const resolveUser = async (verifier: Verifier | undefined, c: Context<AppEnv>, next: Next) => {
  const token = bearerToken(c.req.header('authorization'))
  c.set('user', verifier && token ? await verifier(token) : null)
  await next()
}

${wiring}`
}

export const workosConfigSchema = () => `
    WORKOS_API_KEY: z.preprocess(blankToUndefined, z.string().optional()),
    WORKOS_CLIENT_ID: z.preprocess(blankToUndefined, z.string().optional()),
    WORKOS_JWKS_URL: z.preprocess(blankToUndefined, z.url().optional()),
    WORKOS_ISSUER: z.preprocess(blankToUndefined, z.string().optional()),`

export const workosConfigRefine = () => `
  .superRefine((env, ctx) => {
    if (env.APP_ENV !== 'production') return
    for (const key of ['WORKOS_API_KEY', 'WORKOS_CLIENT_ID'] as const) {
      if (!env[key])
        ctx.addIssue({ code: 'custom', path: [key], message: 'required in production' })
    }
  })`

export const workosHints = () => [
  'workos: set WORKOS_CLIENT_ID (tokens issued to another client are rejected), WORKOS_API_KEY (both required when APP_ENV=production) and WORKOS_ISSUER, the issuer in your WorkOS OpenID configuration. Without WORKOS_ISSUER the iss claim is not checked',
]

export const workosConfigMapping = () => `
    workosApiKey: env.WORKOS_API_KEY,
    workosClientId: env.WORKOS_CLIENT_ID,
    workosJwksUrl: env.WORKOS_JWKS_URL,
    workosIssuer: env.WORKOS_ISSUER,`

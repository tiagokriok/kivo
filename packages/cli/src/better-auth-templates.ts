import type { Manifest } from './manifest.js'

export const BETTER_AUTH_PATH = 'src/shared/auth/better-auth.middleware.ts'
export const BETTER_AUTH_SCHEMA_PATH = 'src/shared/auth/auth.schema.ts'
export const BETTER_AUTH_BASE_PATH = '/api/auth/*'

export const usesBetterAuth = (manifest: Manifest) =>
  manifest.capabilities.auth?.provider === 'better-auth'

const dbProvider = (manifest: Manifest) => manifest.capabilities.db?.provider

export const betterAuthFile = (manifest: Manifest) => {
  const node = manifest.runtime === 'node'
  const prisma = dbProvider(manifest) === 'prisma'
  const perRequest = dbProvider(manifest) === 'drizzle-d1'
  const dialect = dbProvider(manifest) === 'drizzle-postgres' ? 'pg' : 'sqlite'
  const adapterImport = prisma
    ? "import { prismaAdapter } from 'better-auth/adapters/prisma'"
    : "import { drizzleAdapter } from 'better-auth/adapters/drizzle'"
  const database = prisma
    ? "prismaAdapter(db, { provider: 'sqlite' })"
    : `drizzleAdapter(db, { provider: '${dialect}', schema })`
  const dbImport = perRequest
    ? "import { createDb, type Db } from '../db/client'"
    : "import { type Db, db } from '../db/client'"
  const schemaImport = prisma ? '' : "import * as schema from './auth.schema'\n"
  const wiring = perRequest
    ? `type Auth = ReturnType<typeof createAuth>

const cache = new WeakMap<object, Auth>()

const authFor = (c: Context<AppEnv>) => {
  const env = c.env as object
  const cached = cache.get(env)
  if (cached) return cached
  const created = createAuth(createDb(env), getConfig(env))
  cache.set(env, created)
  return created
}`
    : `const auth = createAuth(db, getConfig())

const authFor = (_c: Context<AppEnv>) => auth`
  return `${node ? "import { getConnInfo } from '@hono/node-server/conninfo'\n" : ''}import { betterAuth } from 'better-auth'
${adapterImport}
import { bearer } from 'better-auth/plugins/bearer'
import type { Context, MiddlewareHandler } from 'hono'
import { type Config, getConfig } from '../../config'
import type { AppEnv } from '../../env'
${dbImport}
${schemaImport}import type { AuthUser } from './auth-user'

const CLIENT_IP_HEADER = '${node ? 'x-kivo-client-ip' : 'cf-connecting-ip'}'

const createAuth = (db: Db, config: Config) =>
  betterAuth({
    database: ${database},
    secret: config.betterAuthSecret,
    baseURL: config.betterAuthUrl,
    emailAndPassword: { enabled: true },
    // The default follows NODE_ENV and trusts any x-forwarded-for a client sends.
    rateLimit: { enabled: config.appEnv === 'production' },
    advanced: { ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] } },
    plugins: [bearer()],
  })

${wiring}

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

${
  node
    ? `const clientIp = (c: Context<AppEnv>) => {
  const forwarded = getConfig().trustProxy
    ? c.req.header('x-forwarded-for')?.split(',').at(-1)?.trim()
    : undefined
  try {
    return forwarded || getConnInfo(c).remote.address
  } catch {
    return undefined
  }
}

export const betterAuthHandler = (c: Context<AppEnv>) => {
  const headers = new Headers(c.req.raw.headers)
  const ip = clientIp(c)
  if (ip) headers.set(CLIENT_IP_HEADER, ip)
  else headers.delete(CLIENT_IP_HEADER)
  return authFor(c).handler(new Request(c.req.raw, { headers }))
}`
    : 'export const betterAuthHandler = (c: Context<AppEnv>) => authFor(c).handler(c.req.raw)'
}
`
}

export const betterAuthConfigSchema = () => `
    BETTER_AUTH_SECRET: z.preprocess(blankToUndefined, z.string().min(32).optional()),
    BETTER_AUTH_URL: z.preprocess(blankToUndefined, z.url().optional()),`

export const betterAuthConfigRefine = () => `
  .superRefine((env, ctx) => {
    if (env.APP_ENV === 'production' && !env.BETTER_AUTH_SECRET)
      ctx.addIssue({
        code: 'custom',
        path: ['BETTER_AUTH_SECRET'],
        message: 'required in production',
      })
  })`

export const betterAuthConfigMapping = () => `
    betterAuthSecret: env.BETTER_AUTH_SECRET ?? [crypto.randomUUID(), crypto.randomUUID()].join(''),
    betterAuthUrl: env.BETTER_AUTH_URL,`

export const betterAuthMigrationHint = (manifest: Manifest) =>
  dbProvider(manifest) === 'prisma'
    ? 'better-auth: the user, session, account and verification models are in prisma/schema.prisma. Run db:generate and db:migrate to create the tables'
    : dbProvider(manifest) === 'drizzle-d1'
      ? `better-auth: the user, session, account and verification tables are in ${BETTER_AUTH_SCHEMA_PATH}. Run drizzle-kit generate, then wrangler d1 migrations apply, to create them`
      : `better-auth: the user, session, account and verification tables are in ${BETTER_AUTH_SCHEMA_PATH}. Run db:generate and db:migrate to create them`

export const betterAuthHints = (_packageManager: string, manifest: Manifest) => [
  betterAuthMigrationHint(manifest),
  'better-auth: set BETTER_AUTH_SECRET (32+ characters, required when APP_ENV=production) and BETTER_AUTH_URL (your public base URL)',
  'better-auth: sign-in attempts are limited per client IP in production, counted in memory per process or isolate' +
    (manifest.runtime === 'node'
      ? '. Behind a proxy you control set TRUST_PROXY=true, or every client shares the proxy address'
      : ''),
  ...(manifest.runtime === 'cloudflare-workers'
    ? [
        'wrangler.jsonc: add "compatibility_flags": ["nodejs_compat"], better-auth needs AsyncLocalStorage on Workers',
      ]
    : []),
]

export const betterAuthRemovalHints = [
  'better-auth tables (user, session, account, verification) stay in the database: generate a drop migration and apply it (db:generate and db:migrate, or drizzle-kit generate and wrangler d1 migrations apply on Workers)',
]

const sqliteTimestamp = (column: string) => `integer('${column}', { mode: 'timestamp_ms' })`

const sqliteNow = `sql\`(cast(unixepoch('subsecond') * 1000 as integer))\``

const sqliteSchemaFile = () => `import { sql } from 'drizzle-orm'
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const user = sqliteTable('user', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: integer('email_verified', { mode: 'boolean' }).default(false).notNull(),
  image: text('image'),
  createdAt: ${sqliteTimestamp('created_at')}
    .default(${sqliteNow})
    .notNull(),
  updatedAt: ${sqliteTimestamp('updated_at')}
    .default(${sqliteNow})
    .$onUpdate(() => new Date())
    .notNull(),
})

export const session = sqliteTable(
  'session',
  {
    id: text('id').primaryKey(),
    expiresAt: ${sqliteTimestamp('expires_at')}.notNull(),
    token: text('token').notNull().unique(),
    createdAt: ${sqliteTimestamp('created_at')}
      .default(${sqliteNow})
      .notNull(),
    updatedAt: ${sqliteTimestamp('updated_at')}
      .$onUpdate(() => new Date())
      .notNull(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
  },
  (table) => [index('session_userId_idx').on(table.userId)],
)

export const account = sqliteTable(
  'account',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: ${sqliteTimestamp('access_token_expires_at')},
    refreshTokenExpiresAt: ${sqliteTimestamp('refresh_token_expires_at')},
    scope: text('scope'),
    password: text('password'),
    createdAt: ${sqliteTimestamp('created_at')}
      .default(${sqliteNow})
      .notNull(),
    updatedAt: ${sqliteTimestamp('updated_at')}
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [index('account_userId_idx').on(table.userId)],
)

export const verification = sqliteTable(
  'verification',
  {
    id: text('id').primaryKey(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: ${sqliteTimestamp('expires_at')}.notNull(),
    createdAt: ${sqliteTimestamp('created_at')}
      .default(${sqliteNow})
      .notNull(),
    updatedAt: ${sqliteTimestamp('updated_at')}
      .default(${sqliteNow})
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [index('verification_identifier_idx').on(table.identifier)],
)
`

const postgresSchemaFile =
  () => `import { boolean, index, pgTable, text, timestamp } from 'drizzle-orm/pg-core'

export const user = pgTable('user', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: boolean('email_verified').default(false).notNull(),
  image: text('image'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at')
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
})

export const session = pgTable(
  'session',
  {
    id: text('id').primaryKey(),
    expiresAt: timestamp('expires_at').notNull(),
    token: text('token').notNull().unique(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at')
      .$onUpdate(() => new Date())
      .notNull(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
  },
  (table) => [index('session_userId_idx').on(table.userId)],
)

export const account = pgTable(
  'account',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: timestamp('access_token_expires_at'),
    refreshTokenExpiresAt: timestamp('refresh_token_expires_at'),
    scope: text('scope'),
    password: text('password'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at')
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [index('account_userId_idx').on(table.userId)],
)

export const verification = pgTable(
  'verification',
  {
    id: text('id').primaryKey(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: timestamp('expires_at').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at')
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (table) => [index('verification_identifier_idx').on(table.identifier)],
)
`

export const betterAuthSchemaFile = (manifest: Manifest) =>
  dbProvider(manifest) === 'drizzle-postgres' ? postgresSchemaFile() : sqliteSchemaFile()

export const betterAuthPrismaModels = `
model User {
  id            String    @id
  name          String
  email         String
  emailVerified Boolean   @default(false)
  image         String?
  createdAt     DateTime  @default(now())
  updatedAt     DateTime  @updatedAt
  sessions      Session[]
  accounts      Account[]

  @@unique([email])
  @@map("user")
}

model Session {
  id        String   @id
  expiresAt DateTime
  token     String
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt
  ipAddress String?
  userAgent String?
  userId    String
  user      User     @relation(fields: [userId], references: [id], onDelete: Cascade)

  @@unique([token])
  @@index([userId])
  @@map("session")
}

model Account {
  id                    String    @id
  accountId             String
  providerId            String
  userId                String
  user                  User      @relation(fields: [userId], references: [id], onDelete: Cascade)
  accessToken           String?
  refreshToken          String?
  idToken               String?
  accessTokenExpiresAt  DateTime?
  refreshTokenExpiresAt DateTime?
  scope                 String?
  password              String?
  createdAt             DateTime  @default(now())
  updatedAt             DateTime  @updatedAt

  @@index([userId])
  @@map("account")
}

model Verification {
  id         String   @id
  identifier String
  value      String
  expiresAt  DateTime
  createdAt  DateTime @default(now())
  updatedAt  DateTime @updatedAt

  @@index([identifier])
  @@map("verification")
}
`

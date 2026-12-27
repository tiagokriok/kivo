import {
  AI_CLIENT_PATH,
  AI_FAKE_PATH,
  AI_PORT_PATH,
  AI_RETRY_PATH,
  AI_SSE_PATH,
  ANTHROPIC_AI_ADAPTER_PATH,
  ANTHROPIC_AI_TEST_PATH,
  aiClientFile,
  aiConfigMapping,
  aiConfigRefine,
  aiConfigSchema,
  aiFakeFile,
  aiPort,
  aiProviderHints,
  aiRetryFile,
  aiSseFile,
  anthropicAdapter,
  anthropicTestFile,
  hasResilience,
} from './ai-templates.js'
import {
  AUTH_USER_PATH,
  authUserFile,
  CLERK_AUTH_PATH,
  clerkAuthFile,
  clerkConfigMapping,
  clerkConfigRefine,
  clerkConfigSchema,
  REQUIRE_AUTH_PATH,
  requireAuthFile,
} from './auth-templates.js'
import {
  BETTER_AUTH_BASE_PATH,
  BETTER_AUTH_PATH,
  BETTER_AUTH_SCHEMA_PATH,
  betterAuthConfigMapping,
  betterAuthConfigRefine,
  betterAuthConfigSchema,
  betterAuthFile,
  betterAuthHints,
  betterAuthRemovalHints,
  betterAuthSchemaFile,
  usesBetterAuth,
} from './better-auth-templates.js'
import {
  KV_CACHE_ADAPTER_PATH,
  KV_CACHE_TEST_PATH,
  kvCacheAdapter,
  kvCacheClientFile,
  kvCacheTestFile,
  kvConfigMapping,
  kvConfigSchema,
  kvProviderHints,
} from './cache-kv-templates.js'
import {
  REDIS_CACHE_ADAPTER_PATH,
  REDIS_CACHE_TEST_PATH,
  redisCacheAdapter,
  redisCacheClientFile,
  redisCacheTestFile,
  redisConfigMapping,
  redisConfigRefine,
  redisConfigSchema,
  redisProviderHints,
} from './cache-redis-templates.js'
import {
  CACHE_CLIENT_PATH,
  CACHE_PORT_PATH,
  cacheClientFile,
  cachePort,
  MEMORY_CACHE_ADAPTER_PATH,
  MEMORY_CACHE_TEST_PATH,
  memoryCacheAdapter,
  memoryCacheTestFile,
} from './cache-templates.js'
import { dockerFiles, dockerHints, dockerOptions } from './deploy-docker-templates.js'
import {
  d1ClientFile,
  d1ConfigMapping,
  d1ConfigSchema,
  d1DrizzleConfigFile,
  d1ProviderHints,
  d1TestFile,
} from './drizzle-d1-templates.js'
import {
  postgresClientFile,
  postgresConfigMapping,
  postgresConfigRefine,
  postgresConfigSchema,
  postgresDrizzleConfigFile,
  postgresProviderHints,
  postgresTestFile,
} from './drizzle-postgres-templates.js'
import {
  DB_CLIENT_PATH,
  DB_TEST_PATH,
  DRIZZLE_CONFIG_PATH,
  dbClientFile,
  dbConfigMapping,
  dbConfigSchema,
  dbProviderHints,
  dbTestFile,
  drizzleConfigFile,
} from './drizzle-templates.js'
import type {
  EntryExportSnippet,
  EntryHandlerSnippet,
  EntryWrapperSnippet,
} from './entry-handlers-templates.js'
import { ENV_PATH, renderEnv } from './env-templates.js'
import { eventsFiles } from './events-templates.js'
import {
  FETCH_HTTP_ADAPTER_PATH,
  FETCH_HTTP_TEST_PATH,
  fetchHttpAdapter,
  fetchHttpTestFile,
  HTTP_CLIENT_PATH,
  HTTP_PORT_PATH,
  httpClientFile,
  httpClientsConfigMapping,
  httpClientsConfigRefine,
  httpClientsConfigSchema,
  httpClientsOf,
  httpConfigMapping,
  httpConfigSchema,
  httpPort,
  httpProviderHints,
} from './http-templates.js'
import { UsageError } from './io.js'
import {
  consoleLoggerAdapterFile,
  LOGGER_ADAPTER_PATH,
  LOGGER_MIDDLEWARE_PATH,
  LOGGER_PORT_PATH,
  loggerMiddlewareFile,
  loggerPortFile,
  PINO_LOGGER_ADAPTER_PATH,
  pinoLoggerAdapterFile,
} from './logger-templates.js'
import {
  SMTP_MAIL_ADAPTER_PATH,
  SMTP_MAIL_TEST_PATH,
  smtpConfigMapping,
  smtpConfigRefine,
  smtpConfigSchema,
  smtpMailAdapter,
  smtpMailTestFile,
} from './mail-smtp-templates.js'
import {
  MAIL_CLIENT_PATH,
  MAIL_PORT_PATH,
  mailClientFile,
  mailConfigMapping,
  mailConfigRefine,
  mailConfigSchema,
  mailPort,
  mailProviderHints,
  RESEND_MAIL_ADAPTER_PATH,
  RESEND_MAIL_TEST_PATH,
  resendMailAdapter,
  resendMailTestFile,
} from './mail-templates.js'
import type { Manifest } from './manifest.js'
import { mcpConfigMapping, mcpConfigSchema, mcpFiles, mcpProviderHints } from './mcp-templates.js'
import { hasProtectedResource, OPENAPI_PATH, openApiFile } from './openapi-templates.js'
import {
  PRISMA_CONFIG_PATH,
  PRISMA_SCHEMA_PATH,
  prismaClientFile,
  prismaConfigFile,
  prismaProviderHints,
  prismaSchemaFile,
  prismaTestFile,
} from './prisma-templates.js'
import {
  bullmqConfigMapping,
  bullmqConfigRefine,
  bullmqConfigSchema,
  bullmqProviderHints,
  bullmqQueueFiles,
  bullmqTelemetryHints,
} from './queue-bullmq-templates.js'
import {
  cloudflareQueueConfigMapping,
  cloudflareQueueConfigSchema,
  cloudflareQueueFiles,
  cloudflareQueueHints,
} from './queue-cloudflare-templates.js'
import { queueFiles, queueProviderHints } from './queue-templates.js'
import {
  MEMORY_RATE_LIMIT_ADAPTER_PATH,
  memoryRateLimitAdapter,
  RATE_LIMIT_MIDDLEWARE_PATH,
  RATE_LIMIT_PORT_PATH,
  rateLimitMiddleware,
  rateLimitPort,
} from './rate-limit-templates.js'
import { resilienceFiles, resilienceHints } from './resilience-templates.js'
import { schedulerFiles, schedulerHints } from './scheduler-templates.js'
import {
  FS_STORAGE_ADAPTER_PATH,
  FS_STORAGE_TEST_PATH,
  fsConfigMapping,
  fsConfigRefine,
  fsConfigSchema,
  fsProviderHints,
  fsStorageAdapter,
  fsStorageTestFile,
} from './storage-fs-templates.js'
import {
  R2_STORAGE_ADAPTER_PATH,
  R2_STORAGE_TEST_PATH,
  r2ConfigMapping,
  r2ConfigSchema,
  r2ProviderHints,
  r2StorageAdapter,
  r2StorageTestFile,
} from './storage-r2-templates.js'
import {
  S3_STORAGE_ADAPTER_PATH,
  S3_STORAGE_TEST_PATH,
  STORAGE_CLIENT_PATH,
  STORAGE_PORT_PATH,
  s3ProviderHints,
  s3StorageAdapter,
  s3StorageTestFile,
  storageClientFile,
  storageClientHints,
  storageConfigMapping,
  storageConfigRefine,
  storageConfigSchema,
  storagePort,
} from './storage-templates.js'
import { aiTracingFiles, tracesAi } from './telemetry-ai-templates.js'
import { isTraced, tracingAsyncHints, tracingFiles } from './telemetry-async-templates.js'
import { httpTracingFiles, tracesHttp } from './telemetry-http-templates.js'
import { loggerTraceFiles } from './telemetry-logger-templates.js'
import { mcpTracingFiles } from './telemetry-mcp-templates.js'
import {
  OTEL_TELEMETRY_ADAPTER_PATH,
  OTEL_TELEMETRY_TEST_PATH,
  otelTelemetryAdapter,
  otelTelemetryTestFile,
  TELEMETRY_CLIENT_PATH,
  TELEMETRY_MIDDLEWARE_PATH,
  TELEMETRY_PORT_PATH,
  telemetryClientFile,
  telemetryConfigMapping,
  telemetryConfigRefine,
  telemetryConfigSchema,
  telemetryMiddleware,
  telemetryPort,
  telemetryProviderHints,
} from './telemetry-templates.js'
import { websocketTracingFiles } from './telemetry-websocket-templates.js'
import { versions } from './versions.js'
import {
  WEBSOCKET_ROOM_CLASS,
  websocketCapabilityFiles,
  websocketHints,
} from './websocket-templates.js'
import {
  WORKERS_AI_ADAPTER_PATH,
  WORKERS_AI_TEST_PATH,
  workersAiAdapter,
  workersAiClientFile,
  workersAiConfigMapping,
  workersAiConfigSchema,
  workersAiProviderHints,
  workersAiTestFile,
} from './workers-ai-templates.js'
import {
  WORKOS_AUTH_PATH,
  workosAuthFile,
  workosConfigMapping,
  workosConfigRefine,
  workosConfigSchema,
  workosHints,
} from './workos-templates.js'

export type Runtime = Manifest['runtime']

export const MIDDLEWARE_PATH = 'src/middleware.generated.ts'

export type MiddlewareSnippet = { imports: string[]; call?: string; routes?: string[] }

export type Provider = {
  runtimes: Runtime[]
  dependencies: string[]
  runtimeDependencies?: Partial<Record<Runtime, string[]>>
  runtimeDevDependencies?: Partial<Record<Runtime, string[]>>
  devDependencies?: string[]
  hints?: (packageManager: string, manifest: Manifest) => string[]
  removalHints?: string[]
  requires?: {
    capabilities?: string[]
    validation?: Manifest['validation']
    resourceValidation?: Manifest['validation']
  }
  middleware?: MiddlewareSnippet
  runtimeAlternative?: Partial<Record<Runtime, string>>
  // For a provider that no code of the app depends on, so switching away from its runtime breaks
  // nothing: what `kivo set runtime` says about what it leaves behind.
  unusedOn?: Partial<Record<Runtime, string>>
  // Facts about the project that `files` needs, recorded in the manifest.
  options?: (root: string, packageManager: string) => Promise<Record<string, unknown>>
  files?: (manifest: Manifest) => Record<string, string>
  entryHandlers?: (manifest: Manifest) => EntryHandlerSnippet[]
  entryWrappers?: (manifest: Manifest) => EntryWrapperSnippet[]
  entryExports?: (manifest: Manifest) => EntryExportSnippet[]
}

export type Capability = {
  providers: Record<string, Provider>
}

export type CapabilityRegistry = Record<string, Capability>

export const CONFIG_PATH = 'src/config.ts'
export const CORS_MIDDLEWARE_PATH = 'src/shared/middleware/cors.middleware.ts'

const rateLimitSchema = () => `
    RATE_LIMIT_MAX: z.preprocess(blankToUndefined, z.coerce.number().int().positive().default(100)),
    RATE_LIMIT_WINDOW_MS: z.preprocess(
      blankToUndefined,
      z.coerce.number().int().positive().default(60_000),
    ),`

const trustProxySchema = () => `
    TRUST_PROXY: z
      .preprocess(
        (value) => {
          const unset = blankToUndefined(value)
          return typeof unset === 'string' ? unset.trim().toLowerCase() : unset
        },
        z.enum(['true', 'false', '1', '0']).default('false'),
      )
      .transform((value) => value === 'true' || value === '1'),`

const trustProxyMapping = () => `
    trustProxy: env.TRUST_PROXY,`

const rateLimitMapping = () => `
    rateLimitMax: env.RATE_LIMIT_MAX,
    rateLimitWindowMs: env.RATE_LIMIT_WINDOW_MS,`

type ConfigContribution = { schema: string; mapping: string; refine?: string }

const configContributions = (manifest: Manifest): ConfigContribution[] => {
  const node = manifest.runtime === 'node'
  const { capabilities: installed } = manifest
  return [
    installed['rate-limit'] && {
      schema: rateLimitSchema(),
      mapping: rateLimitMapping(),
    },
    node &&
      (installed['rate-limit'] || usesBetterAuth(manifest)) && {
        schema: trustProxySchema(),
        mapping: trustProxyMapping(),
      },
    installed.db?.provider === 'drizzle-postgres' && {
      schema: postgresConfigSchema(),
      mapping: postgresConfigMapping(),
      refine: postgresConfigRefine(),
    },
    (installed.db?.provider === 'drizzle-sqlite' || installed.db?.provider === 'prisma') && {
      schema: dbConfigSchema(),
      mapping: dbConfigMapping(),
    },
    installed.db?.provider === 'drizzle-d1' && {
      schema: d1ConfigSchema(),
      mapping: d1ConfigMapping(),
    },
    installed.auth?.provider === 'clerk' && {
      schema: clerkConfigSchema(),
      mapping: clerkConfigMapping(),
      refine: clerkConfigRefine(),
    },
    installed.auth?.provider === 'better-auth' && {
      schema: betterAuthConfigSchema(),
      mapping: betterAuthConfigMapping(),
      refine: betterAuthConfigRefine(),
    },
    installed.auth?.provider === 'workos' && {
      schema: workosConfigSchema(),
      mapping: workosConfigMapping(),
      refine: workosConfigRefine(),
    },
    installed.mail?.provider === 'resend' && {
      schema: mailConfigSchema(),
      mapping: mailConfigMapping(),
      refine: mailConfigRefine(),
    },
    installed.mail?.provider === 'smtp' && {
      schema: smtpConfigSchema(),
      mapping: smtpConfigMapping(),
      refine: smtpConfigRefine(),
    },
    installed.storage?.provider === 's3' && {
      schema: storageConfigSchema(),
      mapping: storageConfigMapping(),
      refine: storageConfigRefine(),
    },
    installed.cache?.provider === 'kv' && {
      schema: kvConfigSchema(),
      mapping: kvConfigMapping(),
    },
    installed.storage?.provider === 'r2-binding' && {
      schema: r2ConfigSchema(),
      mapping: r2ConfigMapping(),
    },
    (installed.cache?.provider === 'redis' || installed.queue?.provider === 'bullmq') && {
      schema: redisConfigSchema(),
      mapping: redisConfigMapping(),
      refine: redisConfigRefine(),
    },
    installed.queue?.provider === 'bullmq' && {
      schema: bullmqConfigSchema(),
      mapping: bullmqConfigMapping(),
      refine: bullmqConfigRefine(),
    },
    installed.storage?.provider === 'fs' && {
      schema: fsConfigSchema(),
      mapping: fsConfigMapping(),
      refine: fsConfigRefine(),
    },
    installed.queue?.provider === 'cloudflare-queues' && {
      schema: cloudflareQueueConfigSchema(),
      mapping: cloudflareQueueConfigMapping(),
    },
    installed.http?.provider === 'fetch' && {
      schema: httpConfigSchema(),
      mapping: httpConfigMapping(),
    },
    installed.http?.provider === 'fetch' &&
      httpClientsOf(manifest).length > 0 && {
        schema: httpClientsConfigSchema(httpClientsOf(manifest)),
        mapping: httpClientsConfigMapping(httpClientsOf(manifest)),
        refine: httpClientsConfigRefine(httpClientsOf(manifest)),
      },
    installed.telemetry?.provider === 'otel' && {
      schema: telemetryConfigSchema(),
      mapping: telemetryConfigMapping(),
      refine: telemetryConfigRefine(),
    },
    installed.ai?.provider === 'anthropic' && {
      schema: aiConfigSchema(),
      mapping: aiConfigMapping(),
      refine: aiConfigRefine(),
    },
    installed.ai?.provider === 'workers-ai' && {
      schema: workersAiConfigSchema(),
      mapping: workersAiConfigMapping(),
    },
    installed.mcp?.provider === 'hono' && {
      schema: mcpConfigSchema(),
      mapping: mcpConfigMapping(),
    },
  ].filter((contribution): contribution is ConfigContribution => Boolean(contribution))
}

const configTransform = (contributions: ConfigContribution[]) =>
  contributions.length > 0
    ? `({
    appEnv: env.APP_ENV,
    corsOrigins: env.CORS_ORIGINS,${contributions.map(({ mapping }) => mapping).join('')}
  })`
    : '({ appEnv: env.APP_ENV, corsOrigins: env.CORS_ORIGINS })'

const blankToUndefinedHelper = `
const blankToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value
`

const zodConfigHead = (manifest: Manifest) => {
  const contributions = configContributions(manifest)
  return `import { z } from 'zod'
${contributions.length > 0 ? blankToUndefinedHelper : ''}
const envSchema = z
  .object({
    APP_ENV: z.enum(['development', 'production', 'test']).default('development'),
    CORS_ORIGINS: z
      .string()
      .default('*')
      .transform((value) =>
        value
          .split(',')
          .map((origin) => origin.trim())
          .filter((origin) => origin !== ''),
      )
      .transform((origins) => (origins.length === 0 ? ['*'] : origins)),${contributions.map(({ schema }) => schema).join('')}
  })${contributions.map(({ refine }) => refine ?? '').join('')}
  .transform((env) => ${configTransform(contributions)})

export type Config = z.infer<typeof envSchema>

function parseConfig(env: object): Config {
  const parsed = envSchema.safeParse(env)
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => \`  \${issue.path.join('.')}: \${issue.message}\`)
      .join('\\n')
    throw new Error(\`Invalid environment:\\n\${issues}\`)
  }
  return parsed.data
}
`
}

const zodConfigWorkers = (manifest: Manifest) => `${zodConfigHead(manifest)}
const cache = new WeakMap<object, Config>()

export function getConfig(env: object = {}): Config {
  const cached = cache.get(env)
  if (cached) return cached
  const config = parseConfig(env)
  cache.set(env, config)
  return config
}
`

const configHint = (manifest: Manifest) =>
  manifest.runtime === 'node'
    ? 'config: APP_ENV=production turns on the checks for variables that production needs. It defaults to production when NODE_ENV=production, else to development'
    : 'config: APP_ENV=production turns on the checks for variables that production needs. The deploy script of new projects passes it; in older ones set "deploy": "wrangler deploy --var APP_ENV:production"'

const zodConfigNode = (manifest: Manifest) => `${zodConfigHead(manifest)}
export function getConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const inherited = env.NODE_ENV === 'production' ? { APP_ENV: 'production' } : {}
  return parseConfig({ ...inherited, ...env })
}
`

const renderCorsMiddleware = (manifest: Manifest) => {
  if (!manifest.capabilities.config) {
    return `import { cors } from 'hono/cors'

export const corsMiddleware = cors()
`
  }
  if (manifest.runtime === 'node') {
    return `import { cors } from 'hono/cors'
import { getConfig } from '../../config'

const { corsOrigins } = getConfig()

export const corsMiddleware = cors({ origin: corsOrigins.includes('*') ? '*' : corsOrigins })
`
  }
  return `import type { MiddlewareHandler } from 'hono'
import { cors } from 'hono/cors'
import { getConfig } from '../../config'
import type { AppEnv } from '../../env'

export const corsMiddleware: MiddlewareHandler<AppEnv> = (c, next) => {
  const { corsOrigins } = getConfig(c.env)
  return cors({ origin: corsOrigins.includes('*') ? '*' : corsOrigins })(c, next)
}
`
}

export const capabilities: CapabilityRegistry = {
  config: {
    providers: {
      zod: {
        runtimes: ['cloudflare-workers', 'node'],
        dependencies: ['zod'],
        hints: (_packageManager, manifest) => [configHint(manifest)],
        requires: { validation: 'zod' },
        files: (manifest) => ({
          [CONFIG_PATH]:
            manifest.runtime === 'node' ? zodConfigNode(manifest) : zodConfigWorkers(manifest),
        }),
      },
    },
  },
  logger: {
    providers: {
      console: {
        runtimes: ['cloudflare-workers', 'node'],
        dependencies: [],
        middleware: {
          imports: [
            "import { createConsoleLogger } from './shared/adapters/console-logger.adapter'",
            "import { requestLogger } from './shared/middleware/logger.middleware'",
          ],
          call: 'requestLogger(createConsoleLogger())',
        },
        files: (manifest) => ({
          [LOGGER_PORT_PATH]: loggerPortFile(),
          [LOGGER_ADAPTER_PATH]: consoleLoggerAdapterFile(isTraced(manifest)),
          [LOGGER_MIDDLEWARE_PATH]: loggerMiddlewareFile(),
          ...loggerTraceFiles(manifest, 'console'),
        }),
      },
      pino: {
        runtimes: ['node'],
        dependencies: ['pino'],
        middleware: {
          imports: [
            "import { createPinoLogger } from './shared/adapters/pino-logger.adapter'",
            "import { requestLogger } from './shared/middleware/logger.middleware'",
          ],
          call: 'requestLogger(createPinoLogger())',
        },
        files: (manifest) => ({
          [LOGGER_PORT_PATH]: loggerPortFile(),
          [PINO_LOGGER_ADAPTER_PATH]: pinoLoggerAdapterFile(isTraced(manifest)),
          [LOGGER_MIDDLEWARE_PATH]: loggerMiddlewareFile(),
          ...loggerTraceFiles(manifest, 'pino'),
        }),
      },
    },
  },
  cors: {
    providers: {
      hono: {
        runtimes: ['cloudflare-workers', 'node'],
        dependencies: ['hono'],
        middleware: {
          imports: ["import { corsMiddleware } from './shared/middleware/cors.middleware'"],
          call: 'corsMiddleware',
        },
        files: (manifest) => ({ [CORS_MIDDLEWARE_PATH]: renderCorsMiddleware(manifest) }),
      },
    },
  },
  auth: {
    providers: {
      clerk: {
        runtimes: ['cloudflare-workers', 'node'],
        dependencies: [`@clerk/hono@${versions.clerkHono}`],
        requires: { capabilities: ['config'] },
        middleware: {
          imports: ["import { clerkAuth } from './shared/auth/clerk-auth.middleware'"],
          call: 'clerkAuth',
        },
        files: (manifest) => ({
          [AUTH_USER_PATH]: authUserFile(),
          [REQUIRE_AUTH_PATH]: requireAuthFile(),
          [CLERK_AUTH_PATH]: clerkAuthFile(manifest),
          [ENV_PATH]: renderEnv(manifest),
        }),
      },
      'better-auth': {
        runtimes: ['cloudflare-workers', 'node'],
        dependencies: [`better-auth@${versions.betterAuth}`],
        hints: betterAuthHints,
        removalHints: betterAuthRemovalHints,
        requires: { capabilities: ['config', 'db'] },
        middleware: {
          imports: [
            "import { betterAuthHandler, betterAuthSession } from './shared/auth/better-auth.middleware'",
          ],
          call: 'betterAuthSession',
          routes: [`app.on(['GET', 'POST'], '${BETTER_AUTH_BASE_PATH}', betterAuthHandler)`],
        },
        files: (manifest) => ({
          [AUTH_USER_PATH]: authUserFile(),
          [REQUIRE_AUTH_PATH]: requireAuthFile(),
          [BETTER_AUTH_PATH]: betterAuthFile(manifest),
          ...(manifest.capabilities.db?.provider === 'prisma'
            ? {}
            : { [BETTER_AUTH_SCHEMA_PATH]: betterAuthSchemaFile(manifest) }),
          [ENV_PATH]: renderEnv(manifest),
        }),
      },
      workos: {
        runtimes: ['cloudflare-workers', 'node'],
        dependencies: [`jose@${versions.jose}`],
        hints: workosHints,
        requires: { capabilities: ['config'] },
        middleware: {
          imports: ["import { workosAuth } from './shared/auth/workos-auth.middleware'"],
          call: 'workosAuth',
        },
        files: (manifest) => ({
          [AUTH_USER_PATH]: authUserFile(),
          [REQUIRE_AUTH_PATH]: requireAuthFile(),
          [WORKOS_AUTH_PATH]: workosAuthFile(manifest),
          [ENV_PATH]: renderEnv(manifest),
        }),
      },
    },
  },
  openapi: {
    providers: {
      'zod-openapi': {
        runtimes: ['cloudflare-workers', 'node'],
        dependencies: [
          `@hono/zod-openapi@${versions.honoZodOpenapi}`,
          `@hono/swagger-ui@${versions.honoSwaggerUi}`,
          `zod@${versions.zod}`,
        ],
        requires: { validation: 'zod', resourceValidation: 'zod' },
        files: (manifest) => ({
          [OPENAPI_PATH]: openApiFile({
            guarded: hasProtectedResource(manifest),
          }),
        }),
      },
    },
  },
  'rate-limit': {
    providers: {
      memory: {
        runtimes: ['cloudflare-workers', 'node'],
        dependencies: [],
        middleware: {
          imports: [
            "import { createMemoryRateLimitStore } from './shared/adapters/memory-rate-limit.adapter'",
            "import { rateLimit } from './shared/middleware/rate-limit.middleware'",
          ],
          call: 'rateLimit(createMemoryRateLimitStore())',
        },
        files: (manifest) => ({
          [RATE_LIMIT_PORT_PATH]: rateLimitPort(),
          [MEMORY_RATE_LIMIT_ADAPTER_PATH]: memoryRateLimitAdapter(),
          [RATE_LIMIT_MIDDLEWARE_PATH]: rateLimitMiddleware(manifest),
        }),
      },
    },
  },
  db: {
    providers: {
      'drizzle-d1': {
        runtimes: ['cloudflare-workers'],
        dependencies: [`drizzle-orm@${versions.drizzleOrm}`],
        devDependencies: [`drizzle-kit@${versions.drizzleKit}`, `miniflare@${versions.miniflare}`],
        hints: d1ProviderHints,
        requires: { capabilities: ['config'] },
        files: (manifest) => ({
          [DB_CLIENT_PATH]: d1ClientFile(),
          [DRIZZLE_CONFIG_PATH]: d1DrizzleConfigFile(manifest),
          [DB_TEST_PATH]: d1TestFile(),
        }),
      },
      'drizzle-sqlite': {
        runtimes: ['node'],
        dependencies: [
          `drizzle-orm@${versions.drizzleOrm}`,
          `better-sqlite3@${versions.betterSqlite3}`,
        ],
        devDependencies: [
          `drizzle-kit@${versions.drizzleKit}`,
          `@types/better-sqlite3@${versions.typesBetterSqlite3}`,
        ],
        hints: dbProviderHints,
        requires: { capabilities: ['config'] },
        files: (manifest) => ({
          [DB_CLIENT_PATH]: dbClientFile(),
          [DRIZZLE_CONFIG_PATH]: drizzleConfigFile(manifest),
          [DB_TEST_PATH]: dbTestFile(),
        }),
      },
      'drizzle-postgres': {
        runtimes: ['node'],
        dependencies: [`drizzle-orm@${versions.drizzleOrm}`, `postgres@${versions.postgres}`],
        devDependencies: [
          `drizzle-kit@${versions.drizzleKit}`,
          `@electric-sql/pglite@${versions.pglite}`,
        ],
        hints: postgresProviderHints,
        requires: { capabilities: ['config'] },
        files: (manifest) => ({
          [DB_CLIENT_PATH]: postgresClientFile(),
          [DRIZZLE_CONFIG_PATH]: postgresDrizzleConfigFile(manifest),
          [DB_TEST_PATH]: postgresTestFile(),
        }),
      },
      prisma: {
        runtimes: ['node'],
        dependencies: [
          `@prisma/client@${versions.prisma}`,
          `@prisma/adapter-better-sqlite3@${versions.prisma}`,
        ],
        devDependencies: [`prisma@${versions.prisma}`],
        hints: prismaProviderHints,
        requires: { capabilities: ['config'] },
        files: (manifest) => ({
          [DB_CLIENT_PATH]: prismaClientFile(),
          [PRISMA_CONFIG_PATH]: prismaConfigFile(),
          [PRISMA_SCHEMA_PATH]: prismaSchemaFile(manifest),
          [DB_TEST_PATH]: prismaTestFile(),
        }),
      },
    },
  },
  cache: {
    providers: {
      memory: {
        runtimes: ['cloudflare-workers', 'node'],
        dependencies: [],
        files: () => ({
          [CACHE_PORT_PATH]: cachePort(),
          [MEMORY_CACHE_ADAPTER_PATH]: memoryCacheAdapter(),
          [CACHE_CLIENT_PATH]: cacheClientFile(),
          [MEMORY_CACHE_TEST_PATH]: memoryCacheTestFile(),
        }),
      },
      kv: {
        runtimes: ['cloudflare-workers'],
        runtimeAlternative: { node: 'redis' },
        dependencies: [],
        hints: kvProviderHints,
        requires: { capabilities: ['config'] },
        files: () => ({
          [CACHE_PORT_PATH]: cachePort(),
          [KV_CACHE_ADAPTER_PATH]: kvCacheAdapter(),
          [CACHE_CLIENT_PATH]: kvCacheClientFile(),
          [KV_CACHE_TEST_PATH]: kvCacheTestFile(),
        }),
      },
      redis: {
        runtimes: ['node'],
        runtimeAlternative: { 'cloudflare-workers': 'kv' },
        dependencies: [`ioredis@${versions.ioredis}`],
        hints: redisProviderHints,
        requires: { capabilities: ['config'] },
        files: () => ({
          [CACHE_PORT_PATH]: cachePort(),
          [REDIS_CACHE_ADAPTER_PATH]: redisCacheAdapter(),
          [CACHE_CLIENT_PATH]: redisCacheClientFile(),
          [REDIS_CACHE_TEST_PATH]: redisCacheTestFile(),
        }),
      },
    },
  },
  mail: {
    providers: {
      resend: {
        runtimes: ['cloudflare-workers', 'node'],
        dependencies: [],
        hints: mailProviderHints,
        requires: { capabilities: ['config'] },
        files: (manifest) => ({
          [MAIL_PORT_PATH]: mailPort(),
          [RESEND_MAIL_ADAPTER_PATH]: resendMailAdapter(manifest),
          [RESEND_MAIL_TEST_PATH]: resendMailTestFile(),
          [MAIL_CLIENT_PATH]: mailClientFile('resend', manifest.runtime),
        }),
      },
      smtp: {
        runtimes: ['node'],
        dependencies: [`nodemailer@${versions.nodemailer}`],
        hints: mailProviderHints,
        requires: { capabilities: ['config'] },
        files: () => ({
          [MAIL_PORT_PATH]: mailPort(),
          [SMTP_MAIL_ADAPTER_PATH]: smtpMailAdapter(),
          [MAIL_CLIENT_PATH]: mailClientFile('smtp', 'node'),
          [SMTP_MAIL_TEST_PATH]: smtpMailTestFile(),
        }),
      },
    },
  },
  storage: {
    providers: {
      s3: {
        runtimes: ['cloudflare-workers', 'node'],
        dependencies: [`aws4fetch@${versions.aws4fetch}`],
        hints: () => [...storageClientHints(), ...s3ProviderHints()],
        requires: { capabilities: ['config'] },
        files: (manifest) => ({
          [STORAGE_PORT_PATH]: storagePort(),
          [S3_STORAGE_ADAPTER_PATH]: s3StorageAdapter(manifest),
          [STORAGE_CLIENT_PATH]: storageClientFile('s3', manifest.runtime),
          [S3_STORAGE_TEST_PATH]: s3StorageTestFile(),
        }),
      },
      'r2-binding': {
        runtimes: ['cloudflare-workers'],
        runtimeAlternative: { node: 'fs' },
        dependencies: [],
        devDependencies: [`miniflare@${versions.miniflare}`],
        hints: () => [...storageClientHints(), ...r2ProviderHints()],
        requires: { capabilities: ['config'] },
        files: () => ({
          [STORAGE_PORT_PATH]: storagePort(),
          [R2_STORAGE_ADAPTER_PATH]: r2StorageAdapter(),
          [STORAGE_CLIENT_PATH]: storageClientFile('r2', 'cloudflare-workers'),
          [R2_STORAGE_TEST_PATH]: r2StorageTestFile(),
        }),
      },
      fs: {
        runtimes: ['node'],
        dependencies: [],
        hints: () => [...storageClientHints(), ...fsProviderHints()],
        requires: { capabilities: ['config'] },
        files: () => ({
          [STORAGE_PORT_PATH]: storagePort(),
          [FS_STORAGE_ADAPTER_PATH]: fsStorageAdapter(),
          [STORAGE_CLIENT_PATH]: storageClientFile('fs', 'node'),
          [FS_STORAGE_TEST_PATH]: fsStorageTestFile(),
        }),
      },
    },
  },
  events: {
    providers: {
      memory: {
        runtimes: ['cloudflare-workers', 'node'],
        dependencies: [`zod@${versions.zod}`],
        hints: (_packageManager, manifest) => tracingAsyncHints(manifest),
        files: eventsFiles,
      },
    },
  },
  queue: {
    providers: {
      memory: {
        runtimes: ['cloudflare-workers', 'node'],
        dependencies: [`zod@${versions.zod}`],
        hints: (_packageManager, manifest) => [
          ...queueProviderHints(),
          ...tracingAsyncHints(manifest),
        ],
        files: queueFiles,
      },
      'cloudflare-queues': {
        runtimes: ['cloudflare-workers'],
        runtimeAlternative: { node: 'bullmq' },
        dependencies: [`zod@${versions.zod}`],
        hints: (_packageManager, manifest) => [
          ...cloudflareQueueHints(),
          ...tracingAsyncHints(manifest),
        ],
        requires: { capabilities: ['config'] },
        files: (manifest) => ({
          ...queueFiles(manifest),
          ...cloudflareQueueFiles(manifest),
        }),
        entryHandlers: () => [
          {
            handler: 'queue',
            imports: ["import { queueHandler } from './shared/queue/client'"],
            expression: 'queueHandler',
          },
        ],
      },
      bullmq: {
        runtimes: ['node'],
        runtimeAlternative: { 'cloudflare-workers': 'cloudflare-queues' },
        dependencies: [
          `bullmq@${versions.bullmq}`,
          `ioredis@${versions.ioredis}`,
          `zod@${versions.zod}`,
        ],
        hints: (_packageManager, manifest) => [
          ...bullmqProviderHints(),
          ...(manifest.capabilities.telemetry ? bullmqTelemetryHints() : []),
        ],
        requires: { capabilities: ['config'] },
        files: bullmqQueueFiles,
      },
    },
  },
  scheduler: {
    providers: {
      native: {
        runtimes: ['cloudflare-workers', 'node'],
        dependencies: [`croner@${versions.croner}`],
        hints: (packageManager, manifest) => [
          ...schedulerHints(packageManager, manifest),
          ...tracingAsyncHints(manifest),
        ],
        files: schedulerFiles,
        entryHandlers: (manifest) =>
          manifest.runtime === 'cloudflare-workers'
            ? [
                {
                  handler: 'scheduled',
                  imports: ["import { scheduledHandler } from './shared/scheduler/client'"],
                  expression: 'scheduledHandler',
                },
              ]
            : [],
      },
    },
  },
  resilience: {
    providers: {
      native: {
        runtimes: ['cloudflare-workers', 'node'],
        dependencies: [],
        hints: resilienceHints,
        files: resilienceFiles,
      },
    },
  },
  http: {
    providers: {
      fetch: {
        runtimes: ['cloudflare-workers', 'node'],
        dependencies: [`zod@${versions.zod}`],
        hints: httpProviderHints,
        requires: { capabilities: ['config'] },
        files: (manifest) => ({
          [HTTP_PORT_PATH]: httpPort(manifest),
          [FETCH_HTTP_ADAPTER_PATH]: fetchHttpAdapter(manifest),
          [HTTP_CLIENT_PATH]: httpClientFile(
            manifest.runtime,
            httpClientsOf(manifest),
            tracesHttp(manifest),
          ),
          [FETCH_HTTP_TEST_PATH]: fetchHttpTestFile(manifest),
        }),
      },
    },
  },
  telemetry: {
    providers: {
      otel: {
        runtimes: ['cloudflare-workers', 'node'],
        dependencies: [
          `@opentelemetry/api@${versions.otelApi}`,
          `@opentelemetry/core@${versions.otelCore}`,
          `@opentelemetry/otlp-transformer@${versions.otelOtlpTransformer}`,
          `@opentelemetry/resources@${versions.otelResources}`,
          `@opentelemetry/sdk-trace@${versions.otelSdkTrace}`,
          `@opentelemetry/semantic-conventions@${versions.otelSemanticConventions}`,
        ],
        hints: telemetryProviderHints,
        requires: { capabilities: ['config'] },
        middleware: {
          imports: ["import { requestTelemetry } from './shared/middleware/telemetry.middleware'"],
          call: 'requestTelemetry()',
        },
        files: (manifest) => ({
          [TELEMETRY_PORT_PATH]: telemetryPort(),
          [OTEL_TELEMETRY_ADAPTER_PATH]: otelTelemetryAdapter(),
          [OTEL_TELEMETRY_TEST_PATH]: otelTelemetryTestFile(),
          [TELEMETRY_MIDDLEWARE_PATH]: telemetryMiddleware(manifest),
          [TELEMETRY_CLIENT_PATH]: telemetryClientFile(manifest),
          [ENV_PATH]: renderEnv(manifest),
          ...tracingFiles(manifest),
          ...httpTracingFiles(manifest),
          ...websocketTracingFiles(manifest),
          ...aiTracingFiles(manifest),
          ...mcpTracingFiles(manifest),
        }),
        entryWrappers: (manifest) =>
          manifest.runtime === 'cloudflare-workers'
            ? [
                {
                  imports: ["import { withTelemetry } from './shared/telemetry/client'"],
                  wrapper: 'withTelemetry',
                },
              ]
            : [],
      },
    },
  },
  ai: {
    providers: {
      anthropic: {
        runtimes: ['cloudflare-workers', 'node'],
        dependencies: [`@anthropic-ai/sdk@${versions.anthropicSdk}`, `zod@${versions.zod}`],
        hints: aiProviderHints,
        requires: { capabilities: ['config'] },
        files: (manifest) => ({
          [AI_PORT_PATH]: aiPort(),
          [ANTHROPIC_AI_ADAPTER_PATH]: anthropicAdapter(manifest),
          [ANTHROPIC_AI_TEST_PATH]: anthropicTestFile(),
          [AI_CLIENT_PATH]: aiClientFile(
            manifest.runtime,
            hasResilience(manifest),
            tracesAi(manifest),
          ),
          [AI_SSE_PATH]: aiSseFile(),
          [AI_FAKE_PATH]: aiFakeFile(),
          ...(hasResilience(manifest) ? { [AI_RETRY_PATH]: aiRetryFile() } : {}),
        }),
      },
      'workers-ai': {
        runtimes: ['cloudflare-workers'],
        runtimeAlternative: { node: 'anthropic' },
        dependencies: [`zod@${versions.zod}`],
        hints: workersAiProviderHints,
        requires: { capabilities: ['config'] },
        files: (manifest) => ({
          [AI_PORT_PATH]: aiPort(),
          [WORKERS_AI_ADAPTER_PATH]: workersAiAdapter(),
          [WORKERS_AI_TEST_PATH]: workersAiTestFile(),
          [AI_CLIENT_PATH]: workersAiClientFile(hasResilience(manifest), tracesAi(manifest)),
          [AI_SSE_PATH]: aiSseFile(),
          [AI_FAKE_PATH]: aiFakeFile(),
          ...(hasResilience(manifest) ? { [AI_RETRY_PATH]: aiRetryFile() } : {}),
        }),
      },
    },
  },
  websocket: {
    providers: {
      hono: {
        runtimes: ['cloudflare-workers', 'node'],
        dependencies: [`zod@${versions.zod}`],
        runtimeDependencies: { node: [`ws@${versions.ws}`] },
        runtimeDevDependencies: { node: [`@types/ws@${versions.typesWs}`] },
        hints: websocketHints,
        middleware: {
          imports: ["import { mountWebSockets } from './websockets.generated'"],
          routes: ['mountWebSockets(app)'],
        },
        files: websocketCapabilityFiles,
      },
      'durable-objects': {
        runtimes: ['cloudflare-workers'],
        runtimeAlternative: { node: 'hono' },
        dependencies: [`zod@${versions.zod}`],
        hints: websocketHints,
        middleware: {
          imports: ["import { mountWebSockets } from './websockets.generated'"],
          routes: ['mountWebSockets(app)'],
        },
        files: websocketCapabilityFiles,
        entryExports: () => [
          { statement: `export { ${WEBSOCKET_ROOM_CLASS} } from './shared/websocket/room'` },
        ],
      },
    },
  },
  mcp: {
    providers: {
      hono: {
        runtimes: ['cloudflare-workers', 'node'],
        dependencies: [
          `@modelcontextprotocol/sdk@${versions.modelContextProtocolSdk}`,
          `zod@${versions.zod}`,
        ],
        hints: mcpProviderHints,
        requires: { capabilities: ['config'] },
        middleware: {
          imports: ["import { mcpMiddleware } from './shared/middleware/mcp.middleware'"],
          call: 'mcpMiddleware',
        },
        files: mcpFiles,
      },
    },
  },
  deploy: {
    providers: {
      docker: {
        runtimes: ['node'],
        unusedOn: {
          'cloudflare-workers':
            'Nothing uses its files on Workers, delete them if you are not going back',
        },
        dependencies: [],
        hints: dockerHints,
        options: dockerOptions,
        files: dockerFiles,
      },
    },
  },
}

export const MIDDLEWARE_ORDER = [
  'telemetry',
  'logger',
  'cors',
  'auth',
  'rate-limit',
  'websocket',
  'mcp',
]

const importPath = (line: string) => /from '([^']+)'/.exec(line)?.[1] ?? line

export function installedMiddleware(
  manifest: Manifest,
  registry: CapabilityRegistry = capabilities,
): MiddlewareSnippet[] {
  for (const [name, installed] of Object.entries(manifest.capabilities)) {
    const provider = Object.hasOwn(registry, name)
      ? registry[name]?.providers[installed.provider]
      : undefined
    if (!provider || (provider.middleware && !MIDDLEWARE_ORDER.includes(name))) {
      throw new UsageError(
        `installed capability "${name}" with provider "${installed.provider}" is not available`,
      )
    }
  }
  return MIDDLEWARE_ORDER.flatMap((name) => {
    const installed = manifest.capabilities[name]
    const snippet = installed && registry[name]?.providers[installed.provider]?.middleware
    return snippet ? [snippet] : []
  })
}

export function installedFiles(
  manifest: Manifest,
  registry: CapabilityRegistry = capabilities,
): Record<string, string> {
  installedMiddleware(manifest, registry)
  return Object.fromEntries(
    Object.entries(manifest.capabilities).flatMap(([name, installed]) => {
      const files = registry[name]?.providers[installed.provider]?.files?.(manifest)
      return files ? Object.entries(files) : []
    }),
  )
}

export function renderMiddlewareRegistry(
  manifest: Manifest,
  registry: CapabilityRegistry = capabilities,
): string {
  const snippets = installedMiddleware(manifest, registry)
  const imports = [
    "import type { Hono } from 'hono'",
    ...snippets.flatMap((snippet) => snippet.imports),
    "import type { AppEnv } from './env'",
  ].sort((a, b) => {
    const [left, right] = [importPath(a), importPath(b)]
    const [leftRelative, rightRelative] = [left.startsWith('.'), right.startsWith('.')]
    if (leftRelative !== rightRelative) return leftRelative ? 1 : -1
    return left < right ? -1 : left > right ? 1 : 0
  })
  const calls = snippets
    .flatMap((snippet) => (snippet.call ? [snippet.call] : []))
    .map((call) => `  app.use(${call})\n`)
    .join('')
  const routes = snippets.flatMap((snippet) => snippet.routes ?? []).map((route) => `  ${route}\n`)
  return `${imports.join('\n')}

export function applyMiddleware<T extends Hono<AppEnv>>(app: T): T {
${calls}${routes.join('')}  return app
}
`
}

export function installedEntryHandlers(
  manifest: Manifest,
  registry: CapabilityRegistry = capabilities,
): EntryHandlerSnippet[] {
  return Object.entries(manifest.capabilities).flatMap(
    ([name, installed]) =>
      registry[name]?.providers[installed.provider]?.entryHandlers?.(manifest) ?? [],
  )
}

export function installedEntryExports(
  manifest: Manifest,
  registry: CapabilityRegistry = capabilities,
): EntryExportSnippet[] {
  return Object.entries(manifest.capabilities).flatMap(
    ([name, installed]) =>
      registry[name]?.providers[installed.provider]?.entryExports?.(manifest) ?? [],
  )
}

export function installedEntryWrappers(
  manifest: Manifest,
  registry: CapabilityRegistry = capabilities,
): EntryWrapperSnippet[] {
  return Object.entries(manifest.capabilities).flatMap(
    ([name, installed]) =>
      registry[name]?.providers[installed.provider]?.entryWrappers?.(manifest) ?? [],
  )
}

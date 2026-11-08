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
import type { Manifest } from './manifest.js'
import {
  MEMORY_RATE_LIMIT_ADAPTER_PATH,
  memoryRateLimitAdapter,
  RATE_LIMIT_MIDDLEWARE_PATH,
  RATE_LIMIT_PORT_PATH,
  rateLimitMiddleware,
  rateLimitPort,
} from './rate-limit-templates.js'
import { versions } from './versions.js'

export type Runtime = Manifest['runtime']

export const MIDDLEWARE_PATH = 'src/middleware.generated.ts'

export type MiddlewareSnippet = { imports: string[]; call: string }

export type Provider = {
  runtimes: Runtime[]
  dependencies: string[]
  devDependencies?: string[]
  hints?: (packageManager: string) => string[]
  requires?: { capabilities?: string[]; validation?: Manifest['validation'] }
  middleware?: MiddlewareSnippet
  files?: (manifest: Manifest) => Record<string, string>
}

export type Capability = {
  providers: Record<string, Provider>
}

export type CapabilityRegistry = Record<string, Capability>

export const CONFIG_PATH = 'src/config.ts'
export const CORS_MIDDLEWARE_PATH = 'src/shared/middleware/cors.middleware.ts'

const rateLimitSchema = (node: boolean) => `
    RATE_LIMIT_MAX: z.preprocess(blankToUndefined, z.coerce.number().int().positive().default(100)),
    RATE_LIMIT_WINDOW_MS: z.preprocess(
      blankToUndefined,
      z.coerce.number().int().positive().default(60_000),
    ),${
      node
        ? `
    TRUST_PROXY: z
      .preprocess(
        (value) => {
          const unset = blankToUndefined(value)
          return typeof unset === 'string' ? unset.trim().toLowerCase() : unset
        },
        z.enum(['true', 'false', '1', '0']).default('false'),
      )
      .transform((value) => value === 'true' || value === '1'),`
        : ''
    }`

const rateLimitMapping = (node: boolean) => `
    rateLimitMax: env.RATE_LIMIT_MAX,
    rateLimitWindowMs: env.RATE_LIMIT_WINDOW_MS,${node ? '\n    trustProxy: env.TRUST_PROXY,' : ''}`

const configTransform = (manifest: Manifest) =>
  manifest.capabilities['rate-limit'] || manifest.capabilities.db
    ? `({
    appEnv: env.APP_ENV,
    corsOrigins: env.CORS_ORIGINS,${
      manifest.capabilities['rate-limit'] ? rateLimitMapping(manifest.runtime === 'node') : ''
    }${manifest.capabilities.db ? dbConfigMapping() : ''}
  })`
    : '({ appEnv: env.APP_ENV, corsOrigins: env.CORS_ORIGINS })'

const blankToUndefinedHelper = `
const blankToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value
`

const zodConfigHead = (manifest: Manifest) => `import { z } from 'zod'
${manifest.capabilities['rate-limit'] || manifest.capabilities.db ? blankToUndefinedHelper : ''}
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
      .transform((origins) => (origins.length === 0 ? ['*'] : origins)),${
        manifest.capabilities['rate-limit'] ? rateLimitSchema(manifest.runtime === 'node') : ''
      }${manifest.capabilities.db ? dbConfigSchema() : ''}
  })
  .transform((env) => ${configTransform(manifest)})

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

const zodConfigNode = (manifest: Manifest) => `${zodConfigHead(manifest)}
export function getConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return parseConfig(env)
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
        files: () => ({
          [LOGGER_PORT_PATH]: loggerPortFile(),
          [LOGGER_ADAPTER_PATH]: consoleLoggerAdapterFile(),
          [LOGGER_MIDDLEWARE_PATH]: loggerMiddlewareFile(),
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
        files: () => ({
          [LOGGER_PORT_PATH]: loggerPortFile(),
          [PINO_LOGGER_ADAPTER_PATH]: pinoLoggerAdapterFile(),
          [LOGGER_MIDDLEWARE_PATH]: loggerMiddlewareFile(),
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
        files: () => ({
          [DB_CLIENT_PATH]: dbClientFile(),
          [DRIZZLE_CONFIG_PATH]: drizzleConfigFile(),
          [DB_TEST_PATH]: dbTestFile(),
        }),
      },
    },
  },
}

export const MIDDLEWARE_ORDER = ['logger', 'cors', 'rate-limit']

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
  const calls = snippets.map((snippet) => `  app.use(${snippet.call})\n`).join('')
  return `${imports.join('\n')}

export function applyMiddleware<T extends Hono<AppEnv>>(app: T): T {
${calls}  return app
}
`
}

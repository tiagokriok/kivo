import { UsageError } from './io.js'
import type { Manifest } from './manifest.js'

export type Runtime = Manifest['runtime']

export const MIDDLEWARE_PATH = 'src/middleware.generated.ts'

export type MiddlewareSnippet = { imports: string[]; call: string }

export type Provider = {
  runtimes: Runtime[]
  dependencies: string[]
  requiresValidation?: Manifest['validation']
  middleware?: MiddlewareSnippet
  files?: (manifest: Manifest) => Record<string, string>
}

export type Capability = {
  providers: Record<string, Provider>
}

export type CapabilityRegistry = Record<string, Capability>

export const CONFIG_PATH = 'src/config.ts'
export const CORS_MIDDLEWARE_PATH = 'src/shared/middleware/cors.middleware.ts'

const zodConfigWorkers = () => `import { z } from 'zod'

const envSchema = z
  .object({
    CORS_ORIGINS: z
      .string()
      .default('*')
      .transform((value) =>
        value
          .split(',')
          .map((origin) => origin.trim())
          .filter((origin) => origin !== ''),
      )
      .pipe(z.array(z.string()).min(1)),
  })
  .transform((env) => ({ corsOrigins: env.CORS_ORIGINS }))

export type Config = z.infer<typeof envSchema>

export function getConfig(env: object = {}): Config {
  const parsed = envSchema.safeParse(env)
  if (!parsed.success) {
    throw new Error(\`Invalid environment:\\n\${z.prettifyError(parsed.error)}\`)
  }
  return parsed.data
}
`

const zodConfigNode = () =>
  zodConfigWorkers().replace(
    'getConfig(env: object = {})',
    'getConfig(env: NodeJS.ProcessEnv = process.env)',
  )

const renderCorsMiddleware = (manifest: Manifest) => {
  if (!manifest.capabilities.config) {
    return `import { cors } from 'hono/cors'

export const corsMiddleware = cors()
`
  }
  const read = manifest.runtime === 'node' ? 'getConfig()' : 'getConfig(c.env)'
  return `import type { MiddlewareHandler } from 'hono'
import { cors } from 'hono/cors'
import { getConfig } from '../../config'
import type { AppEnv } from '../../env'

export const corsMiddleware: MiddlewareHandler<AppEnv> = (c, next) => {
  const { corsOrigins } = ${read}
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
        requiresValidation: 'zod',
        files: (manifest) => ({
          [CONFIG_PATH]: manifest.runtime === 'node' ? zodConfigNode() : zodConfigWorkers(),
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

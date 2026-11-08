import { UsageError } from './io.js'
import type { Manifest } from './manifest.js'

export type Runtime = Manifest['runtime']

export const MIDDLEWARE_PATH = 'src/middleware.generated.ts'

export type MiddlewareSnippet = { imports: string[]; call: string }

export type Provider = {
  runtimes: Runtime[]
  dependencies: string[]
  middleware: MiddlewareSnippet
}

export type Capability = {
  kind: 'middleware'
  providers: Record<string, Provider>
}

export type CapabilityRegistry = Record<string, Capability>

export const capabilities: CapabilityRegistry = {
  cors: {
    kind: 'middleware',
    providers: {
      hono: {
        runtimes: ['cloudflare-workers', 'node'],
        dependencies: ['hono'],
        middleware: { imports: ["import { cors } from 'hono/cors'"], call: 'cors()' },
      },
    },
  },
}

export const MIDDLEWARE_ORDER = ['request-logging', 'cors', 'rate-limit']

const importPath = (line: string) => /from '([^']+)'/.exec(line)?.[1] ?? line

export function installedMiddleware(
  manifest: Manifest,
  registry: CapabilityRegistry = capabilities,
): MiddlewareSnippet[] {
  for (const [name, installed] of Object.entries(manifest.capabilities)) {
    const provider = Object.hasOwn(registry, name)
      ? registry[name]?.providers[installed.provider]
      : undefined
    if (!MIDDLEWARE_ORDER.includes(name) || !provider) {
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

export function renderMiddlewareRegistry(
  manifest: Manifest,
  registry: CapabilityRegistry = capabilities,
): string {
  const snippets = installedMiddleware(manifest, registry)
  const imports = [
    "import type { Hono } from 'hono'",
    ...snippets.flatMap((snippet) => snippet.imports),
  ].sort((a, b) => {
    const [left, right] = [importPath(a), importPath(b)]
    return left < right ? -1 : left > right ? 1 : 0
  })
  const calls = snippets.map((snippet) => `  app.use(${snippet.call})\n`).join('')
  return `${imports.join('\n')}
import type { AppEnv } from './env'

export function applyMiddleware<T extends Hono<AppEnv>>(app: T): T {
${calls}  return app
}
`
}

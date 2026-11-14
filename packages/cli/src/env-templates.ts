import type { Manifest } from './manifest.js'

export const ENV_PATH = 'src/env.ts'

export const renderEnv = (manifest: Manifest) => {
  const node = manifest.runtime === 'node'
  const authenticated = Boolean(manifest.capabilities.auth)
  const bindings = node ? 'HttpBindings' : 'CloudflareBindings'
  const traced = Boolean(manifest.capabilities.telemetry)
  const fields = [
    authenticated ? 'user: AuthUser | null' : '',
    traced ? 'otelContext?: Context' : '',
  ].filter(Boolean)
  const variables = fields.length > 0 ? `Variables: { ${fields.join('; ')} }` : ''
  const imports = [
    node ? "import type { HttpBindings } from '@hono/node-server'" : '',
    traced ? "import type { Context } from '@opentelemetry/api'" : '',
    authenticated ? "import type { AuthUser } from './shared/auth/auth-user'" : '',
  ].filter(Boolean)
  const head = imports.length > 0 ? `${imports.join('\n')}\n\n` : ''
  const inline = `export type AppEnv = { Bindings: ${bindings}${variables ? `; ${variables}` : ''} }`
  const type =
    inline.length > 100
      ? `export type AppEnv = {\n  Bindings: ${bindings}\n  ${variables}\n}`
      : inline
  return `${head}${type}\n`
}

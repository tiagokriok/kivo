import type { Manifest } from './manifest.js'

export const ENV_PATH = 'src/env.ts'

export const renderEnv = (manifest: Manifest) => {
  const node = manifest.runtime === 'node'
  const authenticated = Boolean(manifest.capabilities.auth)
  const bindings = node ? 'HttpBindings' : 'CloudflareBindings'
  const variables = authenticated ? '; Variables: { user: AuthUser | null }' : ''
  const imports = [
    node ? "import type { HttpBindings } from '@hono/node-server'" : '',
    authenticated ? "import type { AuthUser } from './shared/auth/auth-user'" : '',
  ].filter(Boolean)
  const head = imports.length > 0 ? `${imports.join('\n')}\n\n` : ''
  return `${head}export type AppEnv = { Bindings: ${bindings}${variables} }\n`
}

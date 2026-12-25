import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Manifest } from '../packages/cli/src/manifest.js'
import { renderManifestFiles } from '../packages/cli/src/render.js'
import { useTempDirs } from './helpers/temp-dir.js'

const makeTempDir = useTempDirs()
const ORIGIN = 'src/shared/middleware/origin.middleware.ts'
const MCP = 'src/shared/middleware/mcp.middleware.ts'
const SOCKETS = 'src/websockets.generated.ts'
const CONFIG = 'src/config.ts'

const manifestFor = (capabilities: Record<string, string>): Manifest => ({
  version: 1,
  runtime: 'cloudflare-workers',
  validation: 'zod',
  modules: {},
  capabilities: Object.fromEntries(
    Object.entries(capabilities).map(([name, provider]) => [name, { provider }]),
  ),
  files: {},
  jobs: [],
  schedules: [],
  listeners: [],
  httpClients: [],
  websockets: [{ name: 'chat' }],
  mcpTools: [],
})

async function loadOrigin() {
  const dir = await makeTempDir()
  const files = renderManifestFiles(manifestFor({ config: 'zod', mcp: 'hono' }))
  await symlink(join(import.meta.dirname, '../node_modules'), join(dir, 'node_modules'))
  for (const path of [CONFIG, ORIGIN]) {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), files[path] as string)
  }
  const { isAllowedOrigin } = (await import(join(dir, ORIGIN))) as {
    isAllowedOrigin: (c: object) => boolean
  }
  return (url: string, origin: string | undefined, env: Record<string, string> = {}) =>
    isAllowedOrigin({ env, req: { url, header: () => origin } })
}

describe('origin check', () => {
  it.each([
    ['no Origin', 'http://localhost:3000/mcp', undefined, {}, true],
    ['the local page itself', 'http://localhost:3000/mcp', 'http://localhost:3000', {}, true],
    ['another site', 'http://localhost:3000/mcp', 'https://evil.example', {}, false],
    ['an opaque origin', 'http://localhost:3000/mcp', 'null', {}, false],
    ['another local port', 'http://localhost:3000/mcp', 'http://localhost:5173', {}, false],
    ['DNS rebinding', 'http://evil.example:3000/mcp', 'http://evil.example:3000', {}, false],
    [
      'the host itself in production, TLS ending at a proxy',
      'http://api.example/mcp',
      'https://api.example',
      { APP_ENV: 'production' },
      true,
    ],
    [
      'another site in production',
      'https://api.example/mcp',
      'https://evil.example',
      { APP_ENV: 'production' },
      false,
    ],
    [
      'an origin in CORS_ORIGINS',
      'http://localhost:3000/mcp',
      'http://localhost:5173',
      { CORS_ORIGINS: 'http://localhost:5173' },
      true,
    ],
    [
      'any origin when CORS_ORIGINS is *',
      'http://localhost:3000/mcp',
      'https://evil.example',
      { CORS_ORIGINS: '*' },
      false,
    ],
  ] as const)('%s', async (_case, url, origin, env, allowed) => {
    const isAllowed = await loadOrigin()

    expect(isAllowed(url, origin, env)).toBe(allowed)
  })

  it('guards mcp always and websockets once auth is installed', () => {
    const open = renderManifestFiles(manifestFor({ config: 'zod', mcp: 'hono', websocket: 'hono' }))
    const authed = renderManifestFiles(
      manifestFor({ config: 'zod', auth: 'workos', websocket: 'durable-objects' }),
    )

    expect(open[MCP]).toContain('if (!isAllowedOrigin(c)) return c.json')
    expect(open[SOCKETS]).toContain("app.get('/ws/chat', chatSocket)")
    expect(authed[SOCKETS]).toContain("app.get('/ws/chat', sameOriginOnly, chatSocket)")
    expect(authed[ORIGIN]).toContain('export const sameOriginOnly')
  })
})

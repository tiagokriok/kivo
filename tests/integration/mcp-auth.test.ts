import { execFile } from 'node:child_process'
import { createSign, generateKeyPairSync } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'
import { versions } from '../../packages/cli/src/versions.js'
import { installDeps } from '../helpers/install-deps.js'
import { runCli } from '../helpers/run-cli.js'
import {
  freePort,
  type Server,
  startServer,
  stopServer,
  waitForHealth,
} from './full-stack-fixture.js'

const run = promisify(execFile)
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        (key === 'VITEST_MAX_WORKERS' || !key.startsWith('VITEST')) && !key.startsWith('NODE_ENV'),
    ),
  ),
  WRANGLER_SEND_METRICS: 'false',
  CI: '1',
}

const whoamiTool = `import { z } from 'zod'
import type { McpToolDefinition } from '../shared/ports/mcp.port'

export const whoamiInputSchema = z.object({})

export const whoamiTool = {
  description: 'Return the authenticated user',
  input: whoamiInputSchema,
  async handler(_input, { user }) {
    return { user }
  },
} satisfies McpToolDefinition<typeof whoamiInputSchema>
`

const whoamiToolTest = `import { describe, expect, it } from 'vitest'
import { whoamiTool } from './whoami.tool'

describe('whoami tool', () => {
  it('returns the authenticated user it receives', async () => {
    const user = { id: 'user_1', email: 'ada@example.com' }

    expect(await whoamiTool.handler({}, { user })).toEqual({ user })
  })
})
`

const base64url = (value: Buffer | string) => Buffer.from(value).toString('base64url')

function signingKeys() {
  const trusted = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const stranger = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const token = (key = trusted.privateKey, offset = 300) => {
    const now = Math.floor(Date.now() / 1000)
    const header = base64url(
      JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'ins_test', cat: 'cl_B7d4PD111AAA' }),
    )
    const claims = base64url(
      JSON.stringify({
        sub: 'user_123',
        sid: 'sess_123',
        azp: 'https://app.example.com',
        iss: 'https://clerk.example.com',
        iat: now - 10,
        nbf: now - 10,
        exp: now + offset,
      }),
    )
    const signature = createSign('RSA-SHA256').update(`${header}.${claims}`).sign(key)
    return `${header}.${claims}.${base64url(signature)}`
  }
  const publicPem = trusted.publicKey.export({ type: 'spki', format: 'pem' }).toString()
  return { token, stranger: stranger.privateKey, publicPem }
}

type McpClient = {
  connect(transport: unknown): Promise<void>
  close(): Promise<void>
  listTools(): Promise<{ tools: { name: string }[] }>
  callTool(call: { name: string; arguments: Record<string, unknown> }): Promise<{
    isError?: boolean
    content: { type: string; text: string }[]
  }>
}

async function connectClient(app: string, url: string, token: string): Promise<McpClient> {
  const sdk = join(app, 'node_modules/@modelcontextprotocol/sdk/dist/esm/client')
  const { Client } = await import(pathToFileURL(join(sdk, 'index.js')).href)
  const { StreamableHTTPClientTransport } = await import(
    pathToFileURL(join(sdk, 'streamableHttp.js')).href
  )
  const client = new Client({ name: 'integration', version: '0.0.0' }) as McpClient
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  )
  return client
}

const toolsList = {
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/list',
}

const postMcp = (url: string, headers: Record<string, string> = {}) =>
  fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(toolsList),
  })

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')(
  'mcp with auth and openapi (integration)',
  () => {
    const roots: string[] = []
    let server: Server | undefined

    afterAll(async () => {
      await stopServer(server)
      await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
    })

    it.each([
      ['cloudflare-workers', []],
      ['node', ['--runtime', 'node']],
    ] as const)(
      'requires the bearer, hands AuthUser to tools and keeps the route out of the document on %s',
      { timeout: 600_000 },
      async (runtime, flags) => {
        const root = await mkdtemp(join(tmpdir(), 'kivo-mcp-auth-'))
        roots.push(root)
        const created = await runCli(
          ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', ...flags],
          { cwd: root },
        )
        expect(created.code).toBe(0)
        const app = join(root, 'my-api')
        await installDeps(app, { env })

        for (const args of [
          ['add', 'config', '--provider', 'zod'],
          ['add', 'mcp', '--provider', 'hono'],
          ['g', 'mcp-tool', 'greet'],
          ['add', 'auth', '--provider', 'clerk'],
          ['add', 'openapi', '--provider', 'zod-openapi'],
          ['g', 'resource', 'notes', '--crud', '--protected'],
          ['g', 'mcp-tool', 'whoami'],
        ]) {
          const result = await runCli(['kivo', ...args], { cwd: app })
          expect(result.code, `${args.join(' ')}\n${result.stderr}`).toBe(0)
        }
        await writeFile(join(app, 'src/mcp/whoami.tool.ts'), whoamiTool)
        await writeFile(join(app, 'src/mcp/whoami.tool.test.ts'), whoamiToolTest)
        await run(
          'npm',
          [
            'install',
            '--no-audit',
            '--no-fund',
            `@modelcontextprotocol/sdk@${versions.modelContextProtocolSdk}`,
            `@clerk/hono@${versions.clerkHono}`,
            `@hono/zod-openapi@${versions.honoZodOpenapi}`,
            `@hono/swagger-ui@${versions.honoSwaggerUi}`,
            `zod@${versions.zod}`,
          ],
          { cwd: app, env },
        )
        await run(
          'npm',
          ['install', '--no-audit', '--no-fund', '-D', `@types/node@${versions.nodeTypes}`],
          { cwd: app, env },
        )

        await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], { cwd: app, env })
        await run('npm', ['run', 'typecheck'], { cwd: app, env }).catch((error) => {
          throw new Error(`${error.stdout}${error.stderr}`)
        })
        const tested = await run('npm', ['test'], { cwd: app, env }).catch((error) => {
          throw new Error(`${error.stdout}${error.stderr}`)
        })
        expect(tested.stdout).not.toMatch(/\d+ failed/)

        const keys = signingKeys()
        const clerk = {
          CLERK_SECRET_KEY: 'sk_test_integration',
          CLERK_PUBLISHABLE_KEY: `pk_test_${Buffer.from('clerk.example.com$').toString('base64')}`,
          CLERK_JWT_KEY: keys.publicPem,
        }
        const port = await freePort()
        if (runtime === 'node') {
          server = startServer('npm', ['run', 'dev'], app, { ...env, ...clerk, PORT: String(port) })
        } else {
          await writeFile(
            join(app, '.dev.vars'),
            Object.entries(clerk)
              .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
              .join('\n'),
          )
          server = startServer(
            join(app, 'node_modules', '.bin', 'wrangler'),
            [
              'dev',
              '--ip',
              '127.0.0.1',
              '--port',
              String(port),
              '--inspector-port',
              String(await freePort()),
            ],
            app,
            env,
            40_000,
          )
        }
        const base = `http://127.0.0.1:${port}`
        await waitForHealth(base, server)
        const url = `${base}/mcp`

        const anonymous = await postMcp(url)
        expect(anonymous.status).toBe(401)
        expect(await anonymous.json()).toEqual({ error: 'Unauthorized' })
        expect((await postMcp(url, { authorization: 'Bearer nonsense' })).status).toBe(401)
        expect(
          (await postMcp(url, { authorization: `Bearer ${keys.token(keys.stranger)}` })).status,
        ).toBe(401)
        expect(
          (await postMcp(url, { authorization: `Bearer ${keys.token(undefined, -60)}` })).status,
        ).toBe(401)
        expect((await fetch(`${base}/notes`)).status).toBe(401)
        expect((await fetch(`${base}/health`)).status).toBe(200)

        const client = await connectClient(app, url, keys.token())
        const { tools } = await client.listTools()
        expect(tools.map((tool) => tool.name).sort()).toEqual(['greet', 'whoami'])
        const greeted = await client.callTool({ name: 'greet', arguments: { name: 'Ada' } })
        expect(JSON.parse(greeted.content[0]?.text ?? '')).toEqual({ message: 'Hello, Ada' })
        const whoami = await client.callTool({ name: 'whoami', arguments: {} })
        expect(whoami.isError).toBeFalsy()
        expect(JSON.parse(whoami.content[0]?.text ?? '')).toEqual({ user: { id: 'user_123' } })
        await client.close()

        const document = (await (await fetch(`${base}/openapi.json`)).json()) as {
          paths: Record<string, unknown>
        }
        expect(Object.keys(document.paths).sort()).toEqual(['/notes', '/notes/{id}'])
        expect(Object.keys(document.paths).some((path) => path.startsWith('/mcp'))).toBe(false)
      },
    )
  },
)

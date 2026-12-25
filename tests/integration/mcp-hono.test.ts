import { execFile } from 'node:child_process'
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

const orderTool = `import { z } from 'zod'
import { type McpToolDefinition, McpToolError } from '../shared/ports/mcp.port'

export const lookupOrderInputSchema = z.object({ id: z.string().min(1) })

export type LookupOrderInput = z.infer<typeof lookupOrderInputSchema>

export const lookupOrderTool = {
  description: 'Look an order up by id',
  input: lookupOrderInputSchema,
  async handler(input: LookupOrderInput) {
    if (input.id === 'missing') throw new McpToolError('order not found')
    return { id: input.id, status: 'shipped' }
  },
} satisfies McpToolDefinition<typeof lookupOrderInputSchema>
`

const orderToolTest = `import { describe, expect, it } from 'vitest'
import { lookupOrderTool } from './lookup-order.tool'

describe('lookup-order tool', () => {
  it('finds an order', async () => {
    expect(await lookupOrderTool.handler({ id: 'o1' })).toEqual({ id: 'o1', status: 'shipped' })
  })

  it('refuses a missing order with a message for the agent', async () => {
    await expect(lookupOrderTool.handler({ id: 'missing' })).rejects.toThrow('order not found')
  })
})
`

type McpClient = {
  connect(transport: unknown): Promise<void>
  close(): Promise<void>
  listTools(): Promise<{ tools: { name: string; description?: string }[] }>
  callTool(call: { name: string; arguments: Record<string, unknown> }): Promise<{
    isError?: boolean
    content: { type: string; text: string }[]
  }>
}

async function connectClient(app: string, url: string): Promise<McpClient> {
  const sdk = join(app, 'node_modules/@modelcontextprotocol/sdk/dist/esm/client')
  const { Client } = await import(pathToFileURL(join(sdk, 'index.js')).href)
  const { StreamableHTTPClientTransport } = await import(
    pathToFileURL(join(sdk, 'streamableHttp.js')).href
  )
  const client = new Client({ name: 'integration', version: '0.0.0' }) as McpClient
  await client.connect(new StreamableHTTPClientTransport(new URL(url)))
  return client
}

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')('mcp hono (integration)', () => {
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
    'serves tools over streamable http, typechecks and passes its tests on %s',
    { timeout: 600_000 },
    async (runtime, flags) => {
      const root = await mkdtemp(join(tmpdir(), 'kivo-mcp-hono-'))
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
        ['g', 'mcp-tool', 'lookup-order'],
      ]) {
        const result = await runCli(['kivo', ...args], { cwd: app })
        expect(result.code, `${args.join(' ')}\n${result.stderr}`).toBe(0)
      }
      const rerun = await runCli(['kivo', 'g', 'mcp-tool', 'greet'], { cwd: app })
      expect(rerun.code).toBe(0)
      expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)

      await writeFile(join(app, 'src/mcp/lookup-order.tool.ts'), orderTool)
      await writeFile(join(app, 'src/mcp/lookup-order.tool.test.ts'), orderToolTest)
      await run(
        'npm',
        [
          'install',
          '--no-audit',
          '--no-fund',
          `@modelcontextprotocol/sdk@${versions.modelContextProtocolSdk}`,
          `zod@${versions.zod}`,
        ],
        { cwd: app, env },
      )
      await run(
        'npm',
        ['install', '--no-audit', '--no-fund', '-D', `@types/node@${versions.nodeTypes}`],
        { cwd: app, env },
      )

      await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], {
        cwd: app,
        env,
      })
      await run('npm', ['run', 'typecheck'], { cwd: app, env }).catch((error) => {
        throw new Error(`${error.stdout}${error.stderr}`)
      })
      const tested = await run('npm', ['test'], { cwd: app, env }).catch((error) => {
        throw new Error(`${error.stdout}${error.stderr}`)
      })
      expect(tested.stdout).not.toMatch(/\d+ failed/)

      const port = await freePort()
      const wrangler = join(app, 'node_modules', '.bin', 'wrangler')
      server =
        runtime === 'node'
          ? startServer('npm', ['run', 'dev'], app, { ...env, PORT: String(port) })
          : startServer(
              wrangler,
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
      const base = `http://127.0.0.1:${port}`
      await waitForHealth(base, server)

      const client = await connectClient(app, `${base}/mcp`)
      const { tools } = await client.listTools()
      expect(tools.map((tool) => tool.name).sort()).toEqual(['greet', 'lookup-order'])

      const greeted = await client.callTool({ name: 'greet', arguments: { name: 'Ada' } })
      expect(greeted.isError).toBeFalsy()
      expect(JSON.parse(greeted.content[0]?.text ?? '')).toEqual({ message: 'Hello, Ada' })

      const found = await client.callTool({ name: 'lookup-order', arguments: { id: 'o1' } })
      expect(JSON.parse(found.content[0]?.text ?? '')).toEqual({ id: 'o1', status: 'shipped' })

      const refused = await client.callTool({ name: 'lookup-order', arguments: { id: 'missing' } })
      expect(refused.isError).toBe(true)
      expect(refused.content[0]?.text).toBe('order not found')

      const invalid = await client.callTool({ name: 'greet', arguments: { name: '' } })
      expect(invalid.isError).toBe(true)
      expect(invalid.content[0]?.text).toContain('Input validation error')
      await client.close()

      expect((await fetch(`${base}/health`)).status).toBe(200)
      expect((await fetch(`${base}/not-mcp`)).status).toBe(404)
      for (const method of ['GET', 'DELETE']) {
        const probe = await fetch(`${base}/mcp`, {
          method,
          headers: { accept: 'text/event-stream' },
        })
        expect(probe.status, method).toBe(405)
        expect(probe.headers.get('allow')).toBe('POST')
      }
    },
  )
})

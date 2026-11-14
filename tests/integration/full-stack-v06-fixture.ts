import { execFile } from 'node:child_process'
import { createSign, generateKeyPairSync, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { expect } from 'vitest'
import { capabilities } from '../../packages/cli/src/capabilities.js'
import { versions } from '../../packages/cli/src/versions.js'
import { runCli } from '../helpers/run-cli.js'
import { startFlakyAnthropic } from './ai-resilience-fixture.js'
import { freePort, type Server, startServer } from './full-stack-fixture.js'
import {
  attribute,
  logLines,
  type OtlpSpan,
  spanNamed,
  startReceiver,
  startUpstream,
  v05Steps,
} from './full-stack-v05-fixture.js'

const run = promisify(execFile)

export const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        (key === 'VITEST_MAX_WORKERS' || !key.startsWith('VITEST')) && !key.startsWith('NODE_ENV'),
    ),
  ),
  WRANGLER_SEND_METRICS: 'false',
  CI: '1',
}

const failed = (error: { stdout?: string; stderr?: string }) =>
  new Error(`${error.stdout}${error.stderr}`)

export type V06Runtime = 'node' | 'cloudflare-workers'

const PROMPT = 'secret-prompt-xyz'
const FRAME = 'secret-frame-xyz'
const KIND_SERVER = 2
const KIND_CLIENT = 3
const STATUS_ERROR = 2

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

const imports = `import { getHttpClient } from './shared/http/client'
import { getLanguageModel } from './shared/ai/client'
import { streamTextSse } from './shared/ai/sse'
import { AiError } from './shared/ports/language-model.port'
`

const routes = (node: boolean) => {
  const envArg = node ? '' : 'c.env'
  return `.get('/billing', async (c) => {
    const result = await getHttpClient(${node ? 'undefined' : 'c.env'}, 'billing').get('/flaky')
    return c.json({ result })
  })
  .get('/ask', async (c) => {
    try {
      const result = await getLanguageModel(${envArg}).generateText({
        messages: [{ role: 'user', content: c.req.query('q') ?? 'hi' }],
      })
      return c.json({ text: result.text })
    } catch (error) {
      return c.json({ code: error instanceof AiError ? error.code : 'unknown' }, 502)
    }
  })
  .get('/stream', (c) =>
    streamTextSse(c, (signal) =>
      getLanguageModel(${envArg}).streamText({
        messages: [{ role: 'user', content: c.req.query('q') ?? 'hi' }],
        signal,
      }),
    ),
  )
  .get('/health'`
}

const base64url = (value: Buffer | string) => Buffer.from(value).toString('base64url')

export function signingKeys() {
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

type Keys = ReturnType<typeof signingKeys>

const clerkEnv = (keys: Keys) => ({
  CLERK_SECRET_KEY: 'sk_test_integration',
  CLERK_PUBLISHABLE_KEY: `pk_test_${Buffer.from('clerk.example.com$').toString('base64')}`,
  CLERK_JWT_KEY: keys.publicPem,
})

const upgradeStatus = (url: string, headers: Record<string, string> = {}) =>
  new Promise<number>((resolve, reject) => {
    const req = httpRequest(url, {
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-key': randomBytes(16).toString('base64'),
        'sec-websocket-version': '13',
        ...headers,
      },
    })
    req.on('response', (res) => {
      res.resume()
      resolve(res.statusCode ?? 0)
    })
    req.on('upgrade', (res, socket) => {
      socket.destroy()
      resolve(res.statusCode ?? 0)
    })
    req.on('error', reject)
    req.end()
  })

type Frame = Record<string, unknown>

async function connect(url: string, headers: Record<string, string>) {
  const socket = new WebSocket(url, { headers } as never)
  const frames: Frame[] = []
  socket.addEventListener('message', (event) => {
    frames.push(JSON.parse(String(event.data)))
  })
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true })
    socket.addEventListener('error', () => reject(new Error(`cannot connect to ${url}`)), {
      once: true,
    })
  })
  const waitFor = async (match: (frame: Frame) => boolean) => {
    const deadline = Date.now() + 10_000
    for (;;) {
      const found = frames.find(match)
      if (found) return found
      if (Date.now() > deadline) throw new Error(`no matching frame in ${JSON.stringify(frames)}`)
      await setTimeout(25)
    }
  }
  return {
    waitFor,
    send: (frame: unknown) =>
      socket.send(typeof frame === 'string' ? frame : JSON.stringify(frame)),
    close: () => socket.close(),
  }
}

export type V06Resources = {
  receiver: Awaited<ReturnType<typeof startReceiver>>
  upstream: Awaited<ReturnType<typeof startUpstream>>
  anthropic: Awaited<ReturnType<typeof startFlakyAnthropic>>
}

export async function startResources(): Promise<V06Resources> {
  return {
    receiver: await startReceiver(),
    upstream: await startUpstream(),
    anthropic: await startFlakyAnthropic(),
  }
}

export async function closeResources(resources: V06Resources | undefined) {
  await resources?.receiver.close()
  await resources?.upstream.close()
  await resources?.anthropic.close()
}

const providerFor = (runtime: V06Runtime) =>
  runtime === 'node' ? 'hono' : ('durable-objects' as const)

export async function scaffoldV06(root: string, runtime: V06Runtime, resources: V06Resources) {
  const node = runtime === 'node'
  const created = await runCli(
    [
      'create-kivo',
      'my-api',
      '--yes',
      '--skip-install',
      '--skip-git',
      ...(node ? ['--runtime', 'node'] : []),
    ],
    { cwd: root },
  )
  expect(created.code).toBe(0)
  const app = join(root, 'my-api')
  await run('npm', ['install', '--no-audit', '--no-fund'], { cwd: app, env })

  const installs: [string, string][] = [
    ['config', 'zod'],
    ['logger', 'console'],
    ['auth', 'clerk'],
    ['resilience', 'native'],
    ['http', 'fetch'],
    ['telemetry', 'otel'],
    ['websocket', providerFor(runtime)],
    ['ai', 'anthropic'],
    ['mcp', 'hono'],
  ]
  const steps = [
    ...installs.map(([name, provider]) => ['add', name, '--provider', provider]),
    ...v05Steps(resources.upstream.url).slice(3),
    ['g', 'websocket', 'chat', '--protected'],
    ['g', 'mcp-tool', 'whoami'],
  ]
  for (const args of steps) {
    const result = await runCli(['kivo', ...args], { cwd: app })
    expect(result.code, `${args.join(' ')}\n${result.stderr}`).toBe(0)
  }
  for (const args of steps) {
    const rerun = await runCli(['kivo', ...args], { cwd: app })
    expect(rerun.code, args.join(' ')).toBe(0)
    expect(rerun.stdout, args.join(' ')).not.toMatch(/^(create|update|delete|conflict) /m)
  }
  await writeFile(join(app, 'src/mcp/whoami.tool.ts'), whoamiTool)
  await writeFile(join(app, 'src/mcp/whoami.tool.test.ts'), whoamiToolTest)

  const providers = installs.map(([name, provider]) => capabilities[name]?.providers[provider])
  const dependencies = providers.flatMap((provider) => [
    ...(provider?.dependencies ?? []),
    ...(provider?.runtimeDependencies?.[runtime] ?? []),
  ])
  const devDependencies = providers.flatMap(
    (provider) => provider?.runtimeDevDependencies?.[runtime] ?? [],
  )
  await run(
    'npm',
    [
      'install',
      '--no-audit',
      '--no-fund',
      `@clerk/hono@${versions.clerkHono}`,
      ...new Set(dependencies),
    ],
    { cwd: app, env },
  ).catch((error) => {
    throw failed(error)
  })
  await run(
    'npm',
    ['install', '--no-audit', '--no-fund', '-D', '@types/node', ...new Set(devDependencies)],
    { cwd: app, env },
  ).catch((error) => {
    throw failed(error)
  })

  const appPath = join(app, 'src/app.ts')
  const source = await readFile(appPath, 'utf8')
  const patched = `${imports}${source}`.replace(".get('/health'", routes(node))
  expect(patched).not.toBe(`${imports}${source}`)
  await writeFile(appPath, patched)

  if (!node) {
    const wranglerPath = join(app, 'wrangler.jsonc')
    const wrangler = JSON.parse(await readFile(wranglerPath, 'utf8'))
    wrangler.compatibility_flags = ['nodejs_als']
    wrangler.durable_objects = {
      bindings: [{ name: 'WEBSOCKET_ROOMS', class_name: 'WebSocketRooms' }],
    }
    wrangler.migrations = [{ tag: 'v1', new_sqlite_classes: ['WebSocketRooms'] }]
    await writeFile(wranglerPath, `${JSON.stringify(wrangler, null, 2)}\n`)
    await run('npm', ['run', 'cf-typegen'], { cwd: app, env })
    const tsconfigPath = join(app, 'tsconfig.json')
    const tsconfig = JSON.parse(await readFile(tsconfigPath, 'utf8'))
    tsconfig.compilerOptions.types = [...tsconfig.compilerOptions.types, 'node']
    await writeFile(tsconfigPath, `${JSON.stringify(tsconfig, null, 2)}\n`)
  }

  const biome = join(app, 'node_modules', '.bin', 'biome')
  await run(biome, ['check', '--write', 'src'], { cwd: app, env })
  await run(biome, ['check', '.'], { cwd: app, env }).catch((error) => {
    throw failed(error)
  })
  await run('npm', ['run', 'typecheck'], { cwd: app, env }).catch((error) => {
    throw failed(error)
  })
  await run('npm', ['test'], { cwd: app, env }).catch((error) => {
    throw failed(error)
  })
  return app
}

export async function startV06Server(
  app: string,
  runtime: V06Runtime,
  resources: V06Resources,
  keys: Keys,
): Promise<{ server: Server; port: number }> {
  const port = await freePort()
  const vars = {
    ...clerkEnv(keys),
    OTEL_EXPORTER_OTLP_ENDPOINT: resources.receiver.endpoint,
    OTEL_SERVICE_NAME: 'integration-api',
    ANTHROPIC_BASE_URL: resources.anthropic.url,
    ANTHROPIC_API_KEY: 'sk-int',
  }
  if (runtime === 'node') {
    const server = startServer(
      join(app, 'node_modules', '.bin', 'tsx'),
      ['src/index.ts'],
      app,
      { ...env, ...vars, PORT: String(port) },
      40_000,
    )
    return { server, port }
  }
  await writeFile(
    join(app, '.dev.vars'),
    Object.entries(vars)
      .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
      .join('\n'),
  )
  const server = startServer(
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
  return { server, port }
}

async function waitForOutput(server: Server, fragment: string) {
  const deadline = Date.now() + 30_000
  while (!server.output().includes(fragment)) {
    if (Date.now() > deadline) throw new Error(`no ${fragment} in output\n${server.output()}`)
    await setTimeout(100)
  }
}

const byId = (spans: OtlpSpan[], id: string | undefined) => {
  const span = spans.find((candidate) => candidate.spanId === id)
  if (!span) throw new Error(`no span ${id}`)
  return span
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` })

async function exerciseWebsocket(port: number, keys: Keys) {
  const http = `http://127.0.0.1:${port}/ws/chat`
  expect(await upgradeStatus(http)).toBe(401)
  expect(await upgradeStatus(http, bearer('nonsense'))).toBe(401)
  expect(await upgradeStatus(http, bearer(keys.token(keys.stranger)))).toBe(401)
  expect(await upgradeStatus(http, bearer(keys.token(undefined, -60)))).toBe(401)

  const socket = await connect(`ws://127.0.0.1:${port}/ws/chat`, bearer(keys.token()))
  socket.send({ type: 'join', room: 'lobby' })
  await socket.waitFor((frame) => frame.type === 'joined')
  socket.send({ type: 'publish', room: 'lobby', data: FRAME })
  await socket.waitFor((frame) => frame.type === 'message')
  socket.send('not json')
  await socket.waitFor((frame) => frame.code === 'invalid_json')
  socket.close()
}

async function exerciseAi(base: string, upstreamHits: (prompt: string) => number) {
  const recovered = await fetch(`${base}/ask?q=overloaded`)
  expect(recovered.status).toBe(200)
  expect(await recovered.json()).toEqual({ text: 'Hello' })
  expect(upstreamHits('overloaded')).toBe(3)

  const denied = await fetch(`${base}/ask?q=unauthorized`)
  expect(denied.status).toBe(502)
  expect(await denied.json()).toEqual({ code: 'auth' })
  expect(upstreamHits('unauthorized')).toBe(1)

  const streamed = await (await fetch(`${base}/stream?q=${PROMPT}`)).text()
  expect(streamed).toContain('event: text')
  expect(streamed).toContain('event: done')
}

async function exerciseMcp(app: string, base: string, keys: Keys) {
  const unauthenticated = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })
  expect(unauthenticated.status).toBe(401)

  const sdk = join(app, 'node_modules/@modelcontextprotocol/sdk/dist/esm/client')
  const { Client } = await import(pathToFileURL(join(sdk, 'index.js')).href)
  const { StreamableHTTPClientTransport } = await import(
    pathToFileURL(join(sdk, 'streamableHttp.js')).href
  )
  const client = new Client({ name: 'integration', version: '0.0.0' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: bearer(keys.token()) },
    }),
  )
  const listed = await client.listTools()
  expect(listed.tools.map((tool: { name: string }) => tool.name)).toContain('whoami')
  const called = await client.callTool({ name: 'whoami', arguments: {} })
  expect(JSON.parse(called.content[0].text).user.id).toBe('user_123')
  await client.close()
}

export async function exerciseV06(
  app: string,
  port: number,
  server: Server,
  resources: V06Resources,
  keys: Keys,
) {
  const { receiver, upstream, anthropic } = resources
  const base = `http://127.0.0.1:${port}`
  const failure = (error: unknown) => new Error(`${error}\n${server.output()}`)

  try {
    const billing = await fetch(`${base}/billing`)
    expect(billing.status).toBe(200)
    expect(await billing.json()).toEqual({ result: { attempts: 3 } })
    expect(upstream.hits.filter((hit) => hit.path === '/flaky')).toHaveLength(3)

    await exerciseWebsocket(port, keys)
    await exerciseAi(base, anthropic.hits)
    await exerciseMcp(app, base, keys)

    for (const message of [
      'websocket connected',
      'websocket message rejected',
      'websocket disconnected',
    ]) {
      await waitForOutput(server, `"message":"${message}"`)
    }
    const [connected] = logLines(server.output(), 'websocket connected')
    expect(connected).toMatchObject({ socket: 'chat', id: expect.any(String) })
    const [rejected] = server
      .output()
      .split('\n')
      .filter((line) => line.includes('"message":"websocket message rejected"'))
    expect(rejected).toContain('"socket":"chat"')
    expect(rejected).toMatch(/"id":"[^"]+"/)
    const [disconnected] = logLines(server.output(), 'websocket disconnected')
    expect(disconnected).toMatchObject({ socket: 'chat', id: expect.any(String) })
  } catch (error) {
    throw failure(error)
  }

  const spans = await receiver.waitForSpans(
    [
      'GET /billing',
      'GET /ask',
      'GET /stream',
      'websocket upgrade chat',
      'websocket message chat',
      'chat claude-opus-5-5',
      'tools/call whoami',
    ],
    60_000,
  )

  const billingRequest = spanNamed(spans, 'GET /billing')
  const client = spans.find(
    (span) => span.kind === KIND_CLIENT && span.parentSpanId === billingRequest.spanId,
  )
  if (!client) throw new Error('no client span under GET /billing')
  expect(attribute(client, 'server.address')).toBe(upstream.host)

  const upgrade = spanNamed(spans, 'websocket upgrade chat')
  const message = spanNamed(spans, 'websocket message chat')
  expect(message.parentSpanId).toBe(upgrade.spanId)
  expect(message.traceId).toBe(upgrade.traceId)
  expect(byId(spans, upgrade.parentSpanId).name).toBe('GET /ws/chat')
  expect(attribute(upgrade, 'websocket.name')).toBe('chat')

  const askRequests = spans.filter((span) => span.name === 'GET /ask')
  const modelCalls = spans.filter((span) => span.name === 'chat claude-opus-5-5')
  const attempts = modelCalls.filter((span) =>
    askRequests.some((request) => request.spanId === span.parentSpanId),
  )
  expect(attempts.length).toBeGreaterThanOrEqual(4)
  expect(attempts.every((span) => span.kind === KIND_CLIENT)).toBe(true)
  expect(attempts.filter((span) => span.status?.code === STATUS_ERROR).length).toBeGreaterThan(0)
  expect(attempts.some((span) => attribute(span, 'error.type') === 'overloaded')).toBe(true)
  expect(attempts.some((span) => attribute(span, 'gen_ai.usage.input_tokens') === 3)).toBe(true)
  const streamRequest = spanNamed(spans, 'GET /stream')
  expect(modelCalls.some((span) => span.parentSpanId === streamRequest.spanId)).toBe(true)

  const toolCall = spanNamed(spans, 'tools/call whoami')
  expect(toolCall.kind).toBe(KIND_SERVER)
  expect(attribute(toolCall, 'gen_ai.tool.name')).toBe('whoami')
  expect(byId(spans, toolCall.parentSpanId).traceId).toBe(toolCall.traceId)

  const everything = receiver.bodies().join('')
  expect(everything).not.toContain(PROMPT)
  expect(everything).not.toContain(FRAME)
}

export const makeRoot = () => mkdtemp(join(tmpdir(), 'kivo-full-stack-v06-'))

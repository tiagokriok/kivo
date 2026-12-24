import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'
import { capabilities } from '../../packages/cli/src/capabilities.js'
import { installDeps } from '../helpers/install-deps.js'
import { runCli } from '../helpers/run-cli.js'
import { startFakeAnthropic } from './ai-anthropic-fixture.js'

const run = promisify(execFile)
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith('VITEST') && !key.startsWith('NODE_ENV'),
    ),
  ),
  WRANGLER_SEND_METRICS: 'false',
  CI: '1',
}

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createNetServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number }
      server.close(() => resolve(port))
    })
  })

const isDead = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null

const failed = (error: { stdout?: string; stderr?: string }) =>
  new Error(`${error.stdout}${error.stderr}`)

type OtlpValue = {
  stringValue?: string
  intValue?: string | number
  arrayValue?: { values?: OtlpValue[] }
}

type OtlpSpan = {
  name: string
  kind: number
  traceId: string
  spanId: string
  parentSpanId?: string
  endTimeUnixNano: string
  status?: { code?: number }
  attributes?: { key: string; value: OtlpValue }[]
}

const unwrap = (value: OtlpValue | undefined): string | number | string[] | undefined => {
  if (!value) return undefined
  if (value.arrayValue) {
    return (value.arrayValue.values ?? []).map((entry) => String(unwrap(entry)))
  }
  return value.stringValue ?? (value.intValue === undefined ? undefined : Number(value.intValue))
}

const attribute = (span: OtlpSpan, key: string) =>
  unwrap(span.attributes?.find((candidate) => candidate.key === key)?.value)

const KIND_SERVER = 2
const KIND_CLIENT = 3
const STATUS_ERROR = 2

async function startReceiver() {
  const bodies: string[] = []
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      bodies.push(Buffer.concat(chunks).toString('utf8'))
      response.setHeader('content-type', 'application/json')
      response.end('{}')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  const spans = (): OtlpSpan[] =>
    bodies.flatMap((body) =>
      JSON.parse(body).resourceSpans.flatMap((resource: { scopeSpans: { spans: OtlpSpan[] }[] }) =>
        resource.scopeSpans.flatMap((scope) => scope.spans),
      ),
    )
  const waitFor = async (expected: Record<string, number>, timeoutMs = 30_000) => {
    const deadline = Date.now() + timeoutMs
    const missing = () =>
      Object.entries(expected).filter(
        ([name, count]) => spans().filter((span) => span.name === name).length < count,
      )
    while (Date.now() < deadline) {
      if (missing().length === 0) return spans()
      await setTimeout(100)
    }
    throw new Error(
      `missing ${JSON.stringify(missing())}, got ${JSON.stringify(spans().map((span) => span.name))}`,
    )
  }
  return {
    endpoint: `http://127.0.0.1:${port}`,
    bodies,
    spans,
    waitFor,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}

type Receiver = Awaited<ReturnType<typeof startReceiver>>

const only = (spans: OtlpSpan[], name: string) => {
  const found = spans.filter((span) => span.name === name)
  if (found.length !== 1) throw new Error(`expected one ${name}, got ${found.length}`)
  return found[0] as OtlpSpan
}

const byId = (spans: OtlpSpan[], id: string | undefined) => {
  const span = spans.find((candidate) => candidate.spanId === id)
  if (!span) throw new Error(`no span ${id}`)
  return span
}

const rawUpgrade = (base: string, path: string, headers: Record<string, string>) =>
  new Promise<number>((resolve, reject) => {
    const request = httpRequest({
      host: base.split(':')[0],
      port: Number(base.split(':')[1]),
      path,
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
        ...headers,
      },
    })
    request.on('upgrade', (response, socket) => {
      socket.destroy()
      resolve(response.statusCode ?? 0)
    })
    request.on('response', (response) => resolve(response.statusCode ?? 0))
    request.on('error', reject)
    request.end()
  })

type Frame = Record<string, unknown>

async function connect(url: string) {
  const socket = new WebSocket(url)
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
  const waitForFrame = async (match: (frame: Frame) => boolean) => {
    const deadline = Date.now() + 10_000
    for (;;) {
      const found = frames.find(match)
      if (found) return found
      if (Date.now() > deadline) throw new Error(`no matching frame in ${JSON.stringify(frames)}`)
      await setTimeout(25)
    }
  }
  return {
    waitForFrame,
    send: (frame: unknown) => socket.send(JSON.stringify(frame)),
    close: () => socket.close(),
  }
}

const orderTool = `import { z } from 'zod'
import { type McpToolDefinition, McpToolError } from '../shared/ports/mcp.port'

export const lookupOrderInputSchema = z.object({ id: z.string().min(1) })

export type LookupOrderInput = z.infer<typeof lookupOrderInputSchema>

export const lookupOrderTool = {
  description: 'Look an order up by id',
  input: lookupOrderInputSchema,
  async handler(input: LookupOrderInput) {
    if (input.id === 'missing') throw new McpToolError('secret-order-error')
    return { id: input.id, status: 'secret-shipped' }
  },
} satisfies McpToolDefinition<typeof lookupOrderInputSchema>
`

const orderToolTest = `import { describe, expect, it } from 'vitest'
import { lookupOrderTool } from './lookup-order.tool'

describe('lookup-order tool', () => {
  it('finds an order', async () => {
    expect(await lookupOrderTool.handler({ id: 'o1' })).toEqual({
      id: 'o1',
      status: 'secret-shipped',
    })
  })
})
`

const PROMPT = 'secret-prompt-xyz'
const FRAME = 'secret-frame-xyz'

const askRoutes = (envArg: string) => `
  .get('/ask', async (c) => {
    const result = await getLanguageModel(${envArg}).generateText({
      messages: [{ role: 'user', content: '${PROMPT}' }],
    })
    return c.json({ text: result.text })
  })
  .get('/stream', (c) =>
    streamTextSse(c, (signal) =>
      getLanguageModel(${envArg}).streamText({
        messages: [{ role: 'user', content: '${PROMPT}' }],
        signal,
      }),
    ),
  )
  .get('/health'`

const workersAiRoutes = `
  .get('/ask', async (c) => {
    const env = withFakeAi(c.env)
    const result = await getLanguageModel(env).generateText({
      messages: [{ role: 'user', content: '${PROMPT}' }],
    })
    await getTelemetry(env).flush()
    return c.json({ text: result.text })
  })
  .get('/stream', (c) =>
    streamTextSse(c, (signal) =>
      getLanguageModel(withFakeAi(c.env)).streamText({
        messages: [{ role: 'user', content: '${PROMPT}' }],
        signal,
      }),
    ),
  )
  .get('/health'`

const fakeAiHelpers = `import { getTelemetry } from './shared/telemetry/client'
import type { WorkersAiBinding } from './shared/adapters/workers-ai-language-model.adapter'

const sse = (events: string[]) => {
  const encoder = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) controller.enqueue(encoder.encode(event))
      controller.close()
    },
  })
}

const fakeBinding: WorkersAiBinding = {
  async run(_model, inputs) {
    if (inputs.stream) {
      return sse(['data: {"response":"Hel"}\\n\\n', 'data: {"response":"lo"}\\n\\n', 'data: [DONE]\\n\\n'])
    }
    return { response: 'Hello', usage: { prompt_tokens: 4, completion_tokens: 6 } }
  },
}

const derived = new WeakMap<object, CloudflareBindings>()

const withFakeAi = (env: CloudflareBindings) => {
  const cached = derived.get(env)
  if (cached) return cached
  const next = { ...env, AI: fakeBinding } as CloudflareBindings
  derived.set(env, next)
  return next
}
`

type Variant = {
  name: string
  node: boolean
  websocket: 'hono' | 'durable-objects'
  ai: 'anthropic' | 'workers-ai'
  mcp: boolean
  logger: boolean
  resilience: boolean
}

const variants: Variant[] = [
  {
    name: 'node',
    node: true,
    websocket: 'hono',
    ai: 'anthropic',
    mcp: true,
    logger: true,
    resilience: true,
  },
  {
    name: 'workers hono',
    node: false,
    websocket: 'hono',
    ai: 'anthropic',
    mcp: true,
    logger: false,
    resilience: false,
  },
  {
    name: 'workers durable objects and workers ai',
    node: false,
    websocket: 'durable-objects',
    ai: 'workers-ai',
    mcp: false,
    logger: true,
    resilience: false,
  },
]

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')(
  'telemetry websocket, ai and mcp (integration)',
  () => {
    const roots: string[] = []
    const closers: (() => Promise<void>)[] = []

    afterAll(async () => {
      await Promise.all(closers.map((close) => close()))
      await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
    })

    async function makeApp(variant: Variant, upstreamUrl: string, receiver: Receiver) {
      const root = await mkdtemp(join(tmpdir(), 'kivo-telemetry-ws-ai-mcp-'))
      roots.push(root)
      const created = await runCli(
        [
          'create-kivo',
          'my-api',
          '--yes',
          '--skip-install',
          '--skip-git',
          ...(variant.node ? ['--runtime', 'node'] : []),
        ],
        { cwd: root },
      )
      expect(created.code).toBe(0)
      const app = join(root, 'my-api')
      const installs: [string, string][] = [
        ['config', 'zod'],
        ['telemetry', 'otel'],
        ...(variant.logger ? ([['logger', 'console']] as [string, string][]) : []),
        ...(variant.resilience ? ([['resilience', 'native']] as [string, string][]) : []),
        ['websocket', variant.websocket],
        ['ai', variant.ai],
        ...(variant.mcp ? ([['mcp', 'hono']] as [string, string][]) : []),
      ]
      for (const [name, provider] of installs) {
        const result = await runCli(['kivo', 'add', name, '--provider', provider], { cwd: app })
        expect(result.code, `${name}\n${result.stderr}`).toBe(0)
      }
      for (const args of [
        ['g', 'websocket', 'chat'],
        ...(variant.mcp ? [['g', 'mcp-tool', 'lookup-order']] : []),
      ]) {
        const result = await runCli(['kivo', ...args], { cwd: app })
        expect(result.code, result.stderr).toBe(0)
      }
      if (variant.mcp) {
        await writeFile(join(app, 'src/mcp/lookup-order.tool.ts'), orderTool)
        await writeFile(join(app, 'src/mcp/lookup-order.tool.test.ts'), orderToolTest)
      }
      const providers = installs.map(([name, provider]) => capabilities[name]?.providers[provider])
      const dependencies = providers.flatMap((provider) => [
        ...(provider?.dependencies ?? []),
        ...(provider?.runtimeDependencies?.[variant.node ? 'node' : 'cloudflare-workers'] ?? []),
      ])
      const devDependencies = providers.flatMap(
        (provider) =>
          provider?.runtimeDevDependencies?.[variant.node ? 'node' : 'cloudflare-workers'] ?? [],
      )
      await installDeps(app, { env })
      await run('npm', ['install', '--no-audit', '--no-fund', ...new Set(dependencies)], {
        cwd: app,
        env,
      }).catch((error) => {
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
      const envArg = variant.node ? '' : 'c.env'
      const imports = [
        "import { getLanguageModel } from './shared/ai/client'",
        "import { streamTextSse } from './shared/ai/sse'",
      ]
      const routes = variant.ai === 'workers-ai' ? workersAiRoutes : askRoutes(envArg)
      const patched = `${imports.join('\n')}\n${source}`
        .replace("\n  .get('/health'", routes)
        .concat(variant.ai === 'workers-ai' ? `\n${fakeAiHelpers}` : '')
      expect(patched).toContain('/ask')
      await writeFile(appPath, patched)

      if (!variant.node) {
        await writeFile(
          join(app, '.dev.vars'),
          [
            `OTEL_EXPORTER_OTLP_ENDPOINT=${receiver.endpoint}`,
            'OTEL_SERVICE_NAME=integration-api',
            `ANTHROPIC_BASE_URL=${upstreamUrl}`,
            'ANTHROPIC_API_KEY=sk-int',
            '',
          ].join('\n'),
        )
        const wranglerPath = join(app, 'wrangler.jsonc')
        const wrangler = JSON.parse(await readFile(wranglerPath, 'utf8'))
        wrangler.compatibility_flags = ['nodejs_als']
        if (variant.websocket === 'durable-objects') {
          wrangler.durable_objects = {
            bindings: [{ name: 'WEBSOCKET_ROOMS', class_name: 'WebSocketRooms' }],
          }
          wrangler.migrations = [{ tag: 'v1', new_sqlite_classes: ['WebSocketRooms'] }]
        }
        if (variant.ai === 'workers-ai') wrangler.ai = { binding: 'AI' }
        await writeFile(wranglerPath, `${JSON.stringify(wrangler, null, 2)}\n`)
        await run('npm', ['run', 'cf-typegen'], { cwd: app, env })
        const tsconfigPath = join(app, 'tsconfig.json')
        const tsconfig = JSON.parse(await readFile(tsconfigPath, 'utf8'))
        tsconfig.compilerOptions.types = [...tsconfig.compilerOptions.types, 'node']
        await writeFile(tsconfigPath, `${JSON.stringify(tsconfig, null, 2)}\n`)
      }

      await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '--write', 'src'], {
        cwd: app,
        env,
      }).catch((error) => {
        throw failed(error)
      })
      await run('npm', ['run', 'typecheck'], { cwd: app, env }).catch((error) => {
        throw failed(error)
      })
      const generated = await run('npm', ['test'], { cwd: app, env }).catch((error) => {
        throw failed(error)
      })
      expect(generated.stdout).not.toMatch(/\d+ failed/)
      if (variant.ai === 'workers-ai') await dropAiBinding(app)
      return app
    }

    // A real AI binding makes wrangler dev open a remote session, which needs a Cloudflare login.
    // The routes use fakeBinding, so the served app does not need it.
    async function dropAiBinding(app: string) {
      const path = join(app, 'wrangler.jsonc')
      const { ai: _ai, ...config } = JSON.parse(await readFile(path, 'utf8'))
      await writeFile(path, `${JSON.stringify(config, null, 2)}\n`)
    }

    async function withServer(
      app: string,
      variant: Variant,
      upstreamUrl: string,
      receiver: Receiver,
      body: (base: string) => Promise<void>,
    ) {
      const port = await freePort()
      const child = variant.node
        ? spawn(join(app, 'node_modules', '.bin', 'tsx'), ['src/index.ts'], {
            cwd: app,
            env: {
              ...env,
              PORT: String(port),
              OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint,
              OTEL_SERVICE_NAME: 'integration-api',
              ANTHROPIC_BASE_URL: upstreamUrl,
              ANTHROPIC_API_KEY: 'sk-int',
            },
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
        : spawn(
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
            { cwd: app, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
          )
      let output = ''
      const collect = (chunk: Buffer) => {
        output = `${output}${chunk}`.slice(-4000)
      }
      child.stdout?.on('data', collect)
      child.stderr?.on('data', collect)
      try {
        const deadline = Date.now() + 90_000
        for (;;) {
          if (isDead(child)) throw new Error(`server exited\n${output}`)
          if (Date.now() > deadline) throw new Error(`timed out waiting for the server\n${output}`)
          try {
            const ready = await fetch(`http://127.0.0.1:${port}/health`, {
              signal: AbortSignal.timeout(5000),
            })
            if (ready.status === 200) break
          } catch {}
          await setTimeout(500)
        }
        await body(`127.0.0.1:${port}`).catch((error) => {
          throw new Error(`${error}\n${output}`)
        })
      } finally {
        if (!isDead(child)) {
          const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
          try {
            if (child.pid) process.kill(-child.pid, 'SIGKILL')
          } catch {}
          await exited
        }
      }
    }

    async function assertAi(base: string, receiver: Receiver, variant: Variant) {
      const model =
        variant.ai === 'anthropic' ? 'claude-opus-5-5' : '@cf/meta/llama-3.3-70b-instruct-fp8-fast'
      expect((await fetch(`http://${base}/ask`)).status).toBe(200)
      const streamed = await (await fetch(`http://${base}/stream`)).text()
      expect(streamed).toContain('event: done')

      const spans = await receiver.waitFor({
        [`chat ${model}`]: 2,
        'GET /ask': 1,
        'GET /stream': 1,
      })
      const calls = spans.filter((span) => span.name === `chat ${model}`)
      const askRequest = only(spans, 'GET /ask')
      const streamRequest = only(spans, 'GET /stream')
      const text = calls.find((span) => span.parentSpanId === askRequest.spanId)
      const stream = calls.find((span) => span.parentSpanId === streamRequest.spanId)
      if (!text || !stream) throw new Error(`chat spans are not children of the requests`)
      expect(text.traceId).toBe(askRequest.traceId)
      expect(stream.traceId).toBe(streamRequest.traceId)
      expect(text.kind).toBe(KIND_CLIENT)
      expect(attribute(text, 'gen_ai.operation.name')).toBe('chat')
      expect(attribute(text, 'gen_ai.provider.name')).toBe(
        variant.ai === 'anthropic' ? 'anthropic' : 'cloudflare.workers_ai',
      )
      expect(attribute(text, 'gen_ai.request.model')).toBe(model)
      expect(attribute(text, 'gen_ai.usage.input_tokens')).toBe(variant.ai === 'anthropic' ? 3 : 4)
      expect(attribute(text, 'gen_ai.usage.output_tokens')).toBe(variant.ai === 'anthropic' ? 5 : 6)
      expect(attribute(text, 'gen_ai.response.finish_reasons')).toEqual(['stop'])
      expect(text.status?.code ?? 0).not.toBe(STATUS_ERROR)
      expect(BigInt(stream.endTimeUnixNano)).toBeGreaterThan(
        BigInt(streamRequest.endTimeUnixNano) - 1n,
      )
      const everything = receiver.bodies.join('')
      expect(everything).not.toContain(PROMPT)
      expect(everything).not.toContain('Hello')
    }

    async function assertWebsocket(base: string, receiver: Receiver, variant: Variant) {
      if (variant.websocket === 'durable-objects') {
        const status = await rawUpgrade(base, '/ws/chat', {
          traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
          tracestate: `vendor=${'x'.repeat(6000)}`,
        })
        expect(status).toBe(101)
      }
      const socket = await connect(`ws://${base}/ws/chat`)
      socket.send({ type: 'join', room: 'lobby' })
      await socket.waitForFrame((frame) => frame.type === 'joined')
      socket.send({ type: 'publish', room: 'lobby', data: FRAME })
      await socket.waitForFrame((frame) => frame.type === 'message')
      socket.send('not json')
      socket.close()

      const durable = variant.websocket === 'durable-objects'
      const spans = await receiver.waitFor({
        'websocket upgrade chat': durable ? 2 : 1,
        'websocket message chat': 2,
        'GET /ws/chat': durable ? 2 : 1,
      })
      const messages = spans.filter((span) => span.name === 'websocket message chat')
      const upgrade = byId(spans, messages[0]?.parentSpanId)
      const request = byId(spans, upgrade.parentSpanId)
      expect(upgrade.name).toBe('websocket upgrade chat')
      expect(request.name).toBe('GET /ws/chat')
      expect(upgrade.traceId).toBe(request.traceId)
      expect(attribute(upgrade, 'websocket.name')).toBe('chat')
      for (const message of messages) {
        expect(message.parentSpanId).toBe(upgrade.spanId)
        expect(message.traceId).toBe(request.traceId)
        expect(attribute(message, 'websocket.name')).toBe('chat')
        expect(message.status?.code ?? 0).not.toBe(STATUS_ERROR)
      }
      expect(messages).toHaveLength(2)
      expect(receiver.bodies.join('')).not.toContain(FRAME)
    }

    async function assertMcp(base: string, app: string, receiver: Receiver) {
      const sdk = join(app, 'node_modules/@modelcontextprotocol/sdk/dist/esm/client')
      const { Client } = await import(pathToFileURL(join(sdk, 'index.js')).href)
      const { StreamableHTTPClientTransport } = await import(
        pathToFileURL(join(sdk, 'streamableHttp.js')).href
      )
      const client = new Client({ name: 'integration', version: '0.0.0' })
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://${base}/mcp`)))
      await client.callTool({ name: 'lookup-order', arguments: { id: 'o1' } })
      await client.callTool({ name: 'lookup-order', arguments: { id: 'missing' } })
      await client.close()

      const spans = await receiver.waitFor({ 'tools/call lookup-order': 2 })
      const calls = spans.filter((span) => span.name === 'tools/call lookup-order')
      for (const call of calls) {
        expect(call.kind).toBe(KIND_SERVER)
        expect(attribute(call, 'mcp.method.name')).toBe('tools/call')
        expect(attribute(call, 'gen_ai.tool.name')).toBe('lookup-order')
        const parent = byId(spans, call.parentSpanId)
        expect(parent.traceId).toBe(call.traceId)
        expect(parent.name).toMatch(/^POST/)
      }
      expect(calls.filter((call) => call.status?.code === STATUS_ERROR)).toHaveLength(1)
      const everything = receiver.bodies.join('')
      expect(everything).not.toContain('secret-order-error')
      expect(everything).not.toContain('secret-shipped')
    }

    it.each(variants)(
      '$name: records spans for upgrades, messages, model calls and tools',
      {
        timeout: 900_000,
      },
      async (variant) => {
        const receiver = await startReceiver()
        const upstream = await startFakeAnthropic()
        closers.push(receiver.close, upstream.close)
        const app = await makeApp(variant, upstream.url, receiver)
        await withServer(app, variant, upstream.url, receiver, async (base) => {
          await assertWebsocket(base, receiver, variant)
          await assertAi(base, receiver, variant)
          if (variant.mcp) await assertMcp(base, app, receiver)
        })
      },
    )
  },
)

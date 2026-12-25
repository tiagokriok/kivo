import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { connect, createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'
import { capabilities } from '../../packages/cli/src/capabilities.js'
import { installDeps } from '../helpers/install-deps.js'
import { runCli } from '../helpers/run-cli.js'

const run = promisify(execFile)
const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379'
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

const reachable = (url: string) =>
  new Promise<boolean>((resolve) => {
    const { hostname, port } = new URL(url)
    const socket = connect({ host: hostname, port: Number(port || 6379), timeout: 1_000 })
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
    socket.once('timeout', () => {
      socket.destroy()
      resolve(false)
    })
  })

const redisAvailable = await reachable(redisUrl)
if (!redisAvailable && process.env.CI && process.env.KIVO_SKIP_INTEGRATION !== '1') {
  throw new Error(`telemetry async (integration): Redis not reachable at ${redisUrl} in CI`)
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

type OtlpSpan = {
  name: string
  kind: number
  traceId: string
  spanId: string
  parentSpanId?: string
  status?: { code?: number }
}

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
  const waitForSpans = async (names: string[], timeoutMs = 30_000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const found = spans()
      if (names.every((name) => found.some((span) => span.name === name))) return found
      await setTimeout(100)
    }
    throw new Error(`missing spans, got ${JSON.stringify(spans().map((span) => span.name))}`)
  }
  return {
    endpoint: `http://127.0.0.1:${port}`,
    bodies,
    spans,
    waitForSpans,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

type Receiver = Awaited<ReturnType<typeof startReceiver>>

const spanNamed = (spans: OtlpSpan[], name: string) => {
  const span = spans.find((candidate) => candidate.name === name)
  if (!span) throw new Error(`no span ${name}`)
  return span
}

const SPAN_KIND_INTERNAL = 1
const SPAN_KIND_CONSUMER = 5
const SPAN_KIND_PRODUCER = 4

function assertAsyncSpans(spans: OtlpSpan[], listeners: boolean) {
  const request = spanNamed(spans, 'POST /users')
  const enqueue = spanNamed(spans, 'enqueue send-welcome')
  const consume = spanNamed(spans, 'consume send-welcome')
  expect(enqueue.kind).toBe(SPAN_KIND_PRODUCER)
  expect(enqueue.traceId).toBe(request.traceId)
  expect(enqueue.parentSpanId).toBe(request.spanId)
  expect(consume.kind).toBe(SPAN_KIND_CONSUMER)
  expect(consume.traceId).toBe(request.traceId)
  expect(consume.parentSpanId).toBe(enqueue.spanId)
  if (!listeners) return
  const listener = spanNamed(spans, 'listen user-created')
  expect(listener.kind).toBe(SPAN_KIND_INTERNAL)
  expect(listener.traceId).toBe(request.traceId)
  expect(listener.parentSpanId).toBe(request.spanId)
}

function assertScheduleSpan(spans: OtlpSpan[]) {
  const task = spanNamed(spans, 'schedule tick')
  const request = spans.find((span) => span.name === 'POST /users')
  expect(task.kind).toBe(SPAN_KIND_INTERNAL)
  expect(task.parentSpanId).toBeUndefined()
  if (request) expect(task.traceId).not.toBe(request.traceId)
}

const jobFile = `import { z } from 'zod'
import type { JobContext, JobDefinition } from '../shared/ports/queue.port'

export const sendWelcomeSchema = z.object({
  id: z.string(),
})

export type SendWelcomePayload = z.infer<typeof sendWelcomeSchema>

export const sendWelcomeJob = {
  schema: sendWelcomeSchema,
  async handler(payload: SendWelcomePayload, _ctx: JobContext): Promise<void> {
    if (payload.id === 'fail') throw new Error('secret-job-failure')
  },
} satisfies JobDefinition<typeof sendWelcomeSchema>
`

const imports = (events: boolean, scheduler: boolean) =>
  `import { getQueue } from './shared/queue/client'
${events ? "import { getEventBus } from './shared/events/client'\n" : ''}${scheduler ? "import { getScheduler } from './shared/scheduler/client'\n" : ''}`

const routes = (events: boolean, scheduler: boolean, node: boolean) =>
  `.post('/users', async (c) => {
    const body = (await c.req.json()) as { id: string }
${events ? "    await getEventBus(c.env).publish('user-created', body)\n" : ''}    await getQueue(${node ? '' : 'c.env'}).enqueue('send-welcome', { id: body.id })
    return c.json({ ok: true }, 202)
  })
${
  scheduler
    ? `  .get('/tick', async (c) => {
    await getScheduler(c.env).dispatch('*/5 * * * *', c.env)
    return c.json({ ok: true })
  })
`
    : ''
}  .get('/warm', (c) => {
    ${events ? 'getEventBus()' : ''}
    return c.json({ ok: true })
  })
  .get('/health'`

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')('telemetry async (integration)', () => {
  const roots: string[] = []
  const receivers: Receiver[] = []

  afterAll(async () => {
    await Promise.all(receivers.map((receiver) => receiver.close()))
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
  })

  async function makeApp(flags: string[], installs: [string, string][], extras: string[]) {
    const root = await mkdtemp(join(tmpdir(), 'kivo-telemetry-async-'))
    roots.push(root)
    const created = await runCli(
      ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', ...flags],
      { cwd: root },
    )
    expect(created.code).toBe(0)
    const app = join(root, 'my-api')
    const all: [string, string][] = [['config', 'zod'], ...installs, ['telemetry', 'otel']]
    for (const [name, provider] of all) {
      const result = await runCli(['kivo', 'add', name, '--provider', provider], { cwd: app })
      expect(result.code, result.stderr).toBe(0)
    }
    const generators: string[][] = [
      ['g', 'job', 'send-welcome'],
      ...(installs.some(([name]) => name === 'events') ? [['g', 'listener', 'user-created']] : []),
      ...(installs.some(([name]) => name === 'scheduler')
        ? [['g', 'schedule', 'tick', '--cron', '*/5 * * * *']]
        : []),
    ]
    for (const args of generators) {
      const result = await runCli(['kivo', ...args], { cwd: app })
      expect(result.code, `${args.join(' ')}\n${result.stderr}`).toBe(0)
    }
    const dependencies = all.flatMap(
      ([name, provider]) => capabilities[name]?.providers[provider]?.dependencies ?? [],
    )
    await installDeps(app, { env })
    await run('npm', ['install', '--no-audit', '--no-fund', ...dependencies, ...extras], {
      cwd: app,
      env,
    }).catch((error) => {
      throw failed(error)
    })
    await writeFile(join(app, 'src/jobs/send-welcome.job.ts'), jobFile)
    const events = installs.some(([name]) => name === 'events')
    const scheduler = installs.some(([name]) => name === 'scheduler')
    const appPath = join(app, 'src/app.ts')
    const source = await readFile(appPath, 'utf8')
    const patched = `${imports(events, scheduler)}${source}`.replace(
      ".get('/health'",
      routes(events, scheduler, flags.includes('node')),
    )
    expect(patched).not.toBe(`${imports(events, scheduler)}${source}`)
    await writeFile(appPath, patched)
    return app
  }

  async function check(app: string) {
    const biome = join(app, 'node_modules', '.bin', 'biome')
    await run(biome, ['check', '--write', 'src'], { cwd: app, env }).catch((error) => {
      throw failed(error)
    })
    await run('npm', ['run', 'typecheck'], { cwd: app, env }).catch((error) => {
      throw failed(error)
    })
    const generated = await run('npm', ['test'], { cwd: app, env }).catch((error) => {
      throw failed(error)
    })
    expect(generated.stdout).not.toMatch(/\d+ failed/)
  }

  async function newReceiver() {
    const receiver = await startReceiver()
    receivers.push(receiver)
    return receiver
  }

  const spawnGroup = (
    command: string,
    args: string[],
    cwd: string,
    extraEnv: Record<string, string>,
  ) => {
    const child = spawn(command, args, {
      cwd,
      env: { ...env, ...extraEnv },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const state = { output: '' }
    const collect = (chunk: Buffer) => {
      state.output = `${state.output}${chunk}`.slice(-4000)
    }
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)
    return { child, state }
  }

  // The tsx bin repeats a signal its child does not acknowledge within 30 ms, then sends SIGKILL.
  // On a busy machine that drops spans, so run the app without that parent process.
  const spawnApp = (entry: string, cwd: string, extraEnv: Record<string, string>) =>
    spawnGroup(process.execPath, ['--import', 'tsx', entry], cwd, extraEnv)

  async function stopGroup(child: ChildProcess, signal: NodeJS.Signals) {
    if (isDead(child)) return
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
    try {
      if (child.pid) process.kill(-child.pid, signal)
    } catch {}
    await exited
  }

  async function waitForHealth(base: string, child: ChildProcess, state: { output: string }) {
    const deadline = Date.now() + 60_000
    for (;;) {
      if (isDead(child)) throw new Error(`process exited\n${state.output}`)
      if (Date.now() > deadline) throw new Error(`timed out waiting for server\n${state.output}`)
      try {
        const ready = await fetch(`${base}/health`, { signal: AbortSignal.timeout(5000) })
        if (ready.status === 200) return
      } catch {}
      await setTimeout(500)
    }
  }

  const post = (base: string, id: string) =>
    fetch(`${base}/users`, {
      method: 'POST',
      body: JSON.stringify({ id }),
      headers: { 'content-type': 'application/json' },
    })

  it('node: links the consumed job, listener and schedule spans to their origin', {
    timeout: 600_000,
  }, async () => {
    const app = await makeApp(
      ['--runtime', 'node'],
      [
        ['events', 'memory'],
        ['queue', 'memory'],
        ['scheduler', 'native'],
      ],
      [],
    )
    await check(app)
    const receiver = await newReceiver()
    const port = await freePort()
    const server = spawnApp('src/index.ts', app, {
      PORT: String(port),
      OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint,
      OTEL_SERVICE_NAME: 'integration-api',
    })
    try {
      const base = `http://127.0.0.1:${port}`
      await waitForHealth(base, server.child, server.state)
      expect((await post(base, 'u1')).status).toBe(202)
      expect((await post(base, 'fail')).status).toBe(202)
      expect((await fetch(`${base}/tick`)).status).toBe(200)
      await stopGroup(server.child, 'SIGTERM')

      const spans = await receiver.waitForSpans([
        'POST /users',
        'enqueue send-welcome',
        'consume send-welcome',
        'listen user-created',
        'schedule tick',
      ])
      assertAsyncSpans(spans, true)
      assertScheduleSpan(spans)
      expect(
        spans.some((span) => span.name === 'consume send-welcome' && span.status?.code === 2),
      ).toBe(true)
      expect(receiver.bodies.join('')).not.toContain('secret-job-failure')
    } finally {
      await stopGroup(server.child, 'SIGKILL')
    }
  })

  it.skipIf(!redisAvailable)(
    'node bullmq: the worker process continues the trace of the request that enqueued the job',
    {
      timeout: 600_000,
    },
    async () => {
      const app = await makeApp(['--runtime', 'node'], [['queue', 'bullmq']], [])
      await check(app)
      const receiver = await newReceiver()
      const port = await freePort()
      const tsx = join(app, 'node_modules', '.bin', 'tsx')
      const common = {
        REDIS_URL: redisUrl,
        OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint,
      }
      const clear = `import { Queue } from 'bullmq'

const queue = new Queue('kivo', { connection: { url: process.env.REDIS_URL } })
await queue.obliterate({ force: true })
await queue.close()
`
      await writeFile(join(app, 'src/clear.ts'), clear)
      await run(tsx, ['src/clear.ts'], { cwd: app, env: { ...env, ...common } })
      const server = spawnApp('src/index.ts', app, {
        ...common,
        PORT: String(port),
        OTEL_SERVICE_NAME: 'integration-api',
      })
      const worker = spawnApp('src/worker.ts', app, {
        ...common,
        OTEL_SERVICE_NAME: 'integration-worker',
      })
      try {
        const base = `http://127.0.0.1:${port}`
        await waitForHealth(base, server.child, server.state)
        await setTimeout(1500)
        expect((await post(base, 'u1')).status, server.state.output).toBe(202)
        await setTimeout(2000)
        await stopGroup(server.child, 'SIGTERM')
        await stopGroup(worker.child, 'SIGTERM')

        const spans = await receiver
          .waitForSpans(['POST /users', 'enqueue send-welcome', 'consume send-welcome'])
          .catch((error) => {
            const { exitCode, signalCode } = worker.child
            throw new Error(
              `${error.message}\nworker exit: ${exitCode ?? signalCode}\n${worker.state.output}`,
            )
          })
        assertAsyncSpans(spans, false)
        expect(worker.state.output).toContain('worker started')
      } finally {
        await stopGroup(server.child, 'SIGKILL')
        await stopGroup(worker.child, 'SIGKILL')
        await run(tsx, ['src/clear.ts'], { cwd: app, env: { ...env, ...common } }).catch(
          () => undefined,
        )
      }
    },
  )

  it('workers: links the queue consumer, listener and scheduled spans under wrangler dev', {
    timeout: 600_000,
  }, async () => {
    const app = await makeApp(
      [],
      [
        ['events', 'memory'],
        ['queue', 'cloudflare-queues'],
        ['scheduler', 'native'],
      ],
      [],
    )
    const receiver = await newReceiver()
    await writeFile(
      join(app, '.dev.vars'),
      [
        `OTEL_EXPORTER_OTLP_ENDPOINT=${receiver.endpoint}`,
        'OTEL_SERVICE_NAME=integration-api',
        '',
      ].join('\n'),
    )
    const wranglerPath = join(app, 'wrangler.jsonc')
    const wranglerConfig = JSON.parse(await readFile(wranglerPath, 'utf8'))
    wranglerConfig.compatibility_flags = ['nodejs_als']
    wranglerConfig.queues = {
      producers: [{ binding: 'QUEUE', queue: 'jobs' }],
      consumers: [{ queue: 'jobs', max_batch_size: 1, max_batch_timeout: 1, max_retries: 1 }],
    }
    await writeFile(wranglerPath, `${JSON.stringify(wranglerConfig, null, 2)}\n`)
    await run('npm', ['run', 'cf-typegen'], { cwd: app, env })
    await check(app)
    await run('npm', ['install', '--no-audit', '--no-fund', '-D', '@types/node'], {
      cwd: app,
      env,
    })
    const tsconfigPath = join(app, 'tsconfig.json')
    const tsconfig = JSON.parse(await readFile(tsconfigPath, 'utf8'))
    tsconfig.compilerOptions.types = [...tsconfig.compilerOptions.types, 'node']
    await writeFile(tsconfigPath, `${JSON.stringify(tsconfig, null, 2)}\n`)
    await run('npm', ['run', 'typecheck'], { cwd: app, env }).catch((error) => {
      throw failed(error)
    })

    const port = await freePort()
    const server = spawnGroup(
      join(app, 'node_modules', '.bin', 'wrangler'),
      [
        'dev',
        '--test-scheduled',
        '--ip',
        '127.0.0.1',
        '--port',
        String(port),
        '--inspector-port',
        String(await freePort()),
      ],
      app,
      {},
    )
    try {
      const base = `http://127.0.0.1:${port}`
      await waitForHealth(base, server.child, server.state)
      expect((await fetch(`${base}/warm`)).status).toBe(200)
      expect((await post(base, 'u1')).status, server.state.output).toBe(202)
      const tick = await fetch(
        `${base}/cdn-cgi/handler/scheduled?cron=${encodeURIComponent('*/5 * * * *')}`,
      )
      expect(tick.status, server.state.output).toBe(200)

      const spans = await receiver.waitForSpans(
        [
          'POST /users',
          'enqueue send-welcome',
          'consume send-welcome',
          'listen user-created',
          'schedule tick',
        ],
        60_000,
      )
      assertAsyncSpans(spans, true)
      assertScheduleSpan(spans)
    } finally {
      await stopGroup(server.child, 'SIGKILL')
    }
  })
})

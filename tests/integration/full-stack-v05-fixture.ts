import { createServer, type Server as HttpServer } from 'node:http'
import { setTimeout } from 'node:timers/promises'
import { expect } from 'vitest'
import type { Server } from './full-stack-fixture.js'

type OtlpAttribute = { key: string; value: { stringValue?: string; intValue?: string | number } }

export type OtlpSpan = {
  name: string
  kind: number
  traceId: string
  spanId: string
  parentSpanId?: string
  status?: { code?: number }
  attributes?: OtlpAttribute[]
}

const SPAN_KIND_CLIENT = 3
const STATUS_ERROR = 2
const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-0[01]$/

export const attribute = (span: OtlpSpan, key: string) => {
  const value = span.attributes?.find((candidate) => candidate.key === key)?.value
  return value?.stringValue ?? (value?.intValue === undefined ? undefined : Number(value.intValue))
}

export async function startReceiver() {
  const bodies: string[] = []
  const server: HttpServer = createServer((request, response) => {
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
    bodies: () => bodies,
    waitForSpans,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

type Receiver = Awaited<ReturnType<typeof startReceiver>>

type UpstreamHit = { path: string; traceparent: string | undefined }

export async function startUpstream() {
  const hits: UpstreamHit[] = []
  const server: HttpServer = createServer((request, response) => {
    const traceparent = request.headers.traceparent
    hits.push({
      path: request.url ?? '',
      traceparent: Array.isArray(traceparent) ? traceparent[0] : traceparent,
    })
    const attempts = hits.filter((hit) => hit.path === request.url).length
    response.setHeader('content-type', 'application/json')
    response.statusCode = request.url === '/flaky' && attempts <= 2 ? 503 : 200
    response.end(JSON.stringify({ attempts }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  return {
    hits,
    host: `127.0.0.1:${port}`,
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

type Upstream = Awaited<ReturnType<typeof startUpstream>>

type LogLine = { message?: string; path?: string; trace_id?: string; span_id?: string }

export const logLines = (output: string, message: string): LogLine[] =>
  output
    .split('\n')
    .flatMap((line) => {
      const start = line.indexOf('{')
      if (start === -1) return []
      try {
        return [JSON.parse(line.slice(start)) as LogLine]
      } catch {
        return []
      }
    })
    .filter((line) => line.message === message)

export async function waitForLog(server: Server, message: string) {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    if (logLines(server.output(), message).length > 0) return
    await setTimeout(100)
  }
  throw new Error(`no "${message}" log line\n${server.output()}`)
}

export async function terminateServer(server: Server) {
  const { child } = server
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  try {
    if (child.pid) process.kill(-child.pid, 'SIGTERM')
  } catch {
    return
  }
  await exited
}

export const v05Steps = (upstreamUrl: string) => [
  ['add', 'resilience', '--provider', 'native'],
  ['add', 'http', '--provider', 'fetch'],
  ['add', 'telemetry', '--provider', 'otel'],
  ['g', 'http-client', 'billing', '--base-url', upstreamUrl],
]

export const v05ListenerFile = `import { createConsoleLogger } from '../shared/adapters/console-logger.adapter'
import type { UserCreatedPayload } from '../events/user-created.event'

export async function handleUserCreated(payload: UserCreatedPayload): Promise<void> {
  createConsoleLogger().info('listened', { id: payload.id })
}
`

export const v05JobFile = `import { z } from 'zod'
import { createConsoleLogger } from '../shared/adapters/console-logger.adapter'
import type { JobContext, JobDefinition } from '../shared/ports/queue.port'

export const sendWelcomeSchema = z.object({
  id: z.string(),
})

export type SendWelcomePayload = z.infer<typeof sendWelcomeSchema>

export const sendWelcomeJob = {
  schema: sendWelcomeSchema,
  async handler(payload: SendWelcomePayload, _ctx: JobContext): Promise<void> {
    createConsoleLogger().info('welcomed', { id: payload.id })
  },
} satisfies JobDefinition<typeof sendWelcomeSchema>
`

export const v05Imports = `import { getEventBus } from './shared/events/client'
import { getHttpClient } from './shared/http/client'
import { getQueue } from './shared/queue/client'
import { getScheduler } from './shared/scheduler/client'
`

export const v05Routes = (node: boolean) => `.post('/users', async (c) => {
    const body = (await c.req.json()) as { id: string }
    await getEventBus(c.env).publish('user-created', body)
    await getQueue(${node ? '' : 'c.env'}).enqueue('send-welcome', { id: body.id })
    return c.json({ ok: true }, 202)
  })
  .get('/billing', async (c) => {
    const result = await getHttpClient(${node ? 'undefined' : 'c.env'}, 'billing').get('/flaky')
    return c.json({ result })
  })
  .get('/tick', async (c) => {
    await getScheduler(c.env).dispatch('*/5 * * * *', c.env)
    return c.json({ ok: true })
  })
  .get('/health'`

export const spanNamed = (spans: OtlpSpan[], name: string) => {
  const span = spans.find((candidate) => candidate.name === name)
  if (!span) throw new Error(`no span ${name}`)
  return span
}

type Scenario = {
  base: string
  server: Server
  receiver: Receiver
  upstream: Upstream
  tick: () => Promise<void>
  flush: () => Promise<void>
}

export async function exerciseV05({ base, server, receiver, upstream, tick, flush }: Scenario) {
  const created = await fetch(`${base}/users`, {
    method: 'POST',
    body: JSON.stringify({ id: 'u1' }),
    headers: { 'content-type': 'application/json' },
  })
  expect(created.status, server.output()).toBe(202)
  const billing = await fetch(`${base}/billing`)
  expect(billing.status, server.output()).toBe(200)
  expect(await billing.json()).toEqual({ result: { attempts: 3 } })
  await tick()
  await waitForLog(server, 'welcomed')
  await waitForLog(server, 'listened')
  await flush()

  const spans = await receiver.waitForSpans(
    [
      'POST /users',
      'enqueue send-welcome',
      'consume send-welcome',
      'listen user-created',
      'schedule tick',
      'GET /billing',
    ],
    60_000,
  )

  const request = spanNamed(spans, 'POST /users')
  const enqueue = spanNamed(spans, 'enqueue send-welcome')
  const consume = spanNamed(spans, 'consume send-welcome')
  const listener = spanNamed(spans, 'listen user-created')
  expect(enqueue.traceId).toBe(request.traceId)
  expect(enqueue.parentSpanId).toBe(request.spanId)
  expect(consume.traceId).toBe(request.traceId)
  expect(consume.parentSpanId).toBe(enqueue.spanId)
  expect(listener.traceId).toBe(request.traceId)
  expect(listener.parentSpanId).toBe(request.spanId)
  const schedule = spanNamed(spans, 'schedule tick')
  expect(schedule.parentSpanId).toBeUndefined()
  expect(schedule.traceId).not.toBe(request.traceId)

  const billingRequest = spanNamed(spans, 'GET /billing')
  const client = spans.find(
    (span) => span.kind === SPAN_KIND_CLIENT && span.parentSpanId === billingRequest.spanId,
  )
  if (!client) throw new Error('no client span under GET /billing')
  expect(client.traceId).toBe(billingRequest.traceId)
  expect(attribute(client, 'server.address')).toBe(upstream.host)
  expect(attribute(client, 'http.response.status_code')).toBe(200)
  expect(client.status?.code ?? 0).not.toBe(STATUS_ERROR)

  const attempts = upstream.hits.filter((hit) => hit.path === '/flaky')
  expect(attempts).toHaveLength(3)
  for (const attempt of attempts) {
    const sent = TRACEPARENT.exec(attempt.traceparent ?? '')
    expect(sent?.[1]).toBe(billingRequest.traceId)
    expect(sent?.[2]).toBe(client.spanId)
  }

  const requestLog = logLines(server.output(), 'request').find((line) => line.path === '/billing')
  expect(requestLog?.trace_id).toBe(billingRequest.traceId)
  expect(requestLog?.span_id).toBe(billingRequest.spanId)
  const [welcomed] = logLines(server.output(), 'welcomed')
  expect(welcomed?.trace_id).toBe(request.traceId)
  expect(welcomed?.span_id).toBe(consume.spanId)
  const [listened] = logLines(server.output(), 'listened')
  expect(listened?.trace_id).toBe(request.traceId)
  expect(listened?.span_id).toBe(listener.spanId)
}

import type { Manifest } from './manifest.js'
import { isTraced } from './telemetry-async-templates.js'

export const TELEMETRY_WEBSOCKET_PATH = 'src/shared/telemetry/websocket.ts'
export const TELEMETRY_WEBSOCKET_TEST_PATH = 'src/shared/telemetry/websocket.test.ts'

export const tracesWebsocket = (manifest: Manifest) =>
  isTraced(manifest) && Boolean(manifest.capabilities.websocket)

const isDurable = (manifest: Manifest) =>
  manifest.capabilities.websocket?.provider === 'durable-objects'

export const websocketTracingFiles = (manifest: Manifest): Record<string, string> =>
  tracesWebsocket(manifest)
    ? {
        [TELEMETRY_WEBSOCKET_PATH]: websocketTracingFile(manifest),
        [TELEMETRY_WEBSOCKET_TEST_PATH]: websocketTracingTestFile(manifest),
      }
    : {}

export const websocketTracingHint = (manifest: Manifest) =>
  `telemetry: each websocket upgrade is a "websocket upgrade <name>" span under the request span and each handled message a "websocket message <name>" span under the upgrade${
    isDurable(manifest)
      ? ' (only the 55 byte traceparent of the upgrade is kept in the connection attachment)'
      : ''
  }. Frame contents are never recorded`

export const websocketTracingFile = (manifest: Manifest) => {
  const node = manifest.runtime === 'node'
  const durable = isDurable(manifest)
  return `import { type Context, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api'
import type { MiddlewareHandler } from 'hono'
import type { Telemetry } from '../ports/telemetry.port'
import { getTelemetry } from './client'
${
  durable
    ? `import {
  activeContext,
  injectTraceContext,
  parseTraceCarrier,
  runInContext,
  type TraceCarrier,
} from './tracing'`
    : "import { activeContext, runInContext } from './tracing'"
}

const FLUSH_AFTER_MESSAGE = ${!node}

export type WebsocketTelemetry = () => Telemetry | undefined

async function inSpan<T>(
  telemetry: Telemetry,
  name: string,
  socket: string,
  parent: Context,
  run: () => Promise<T> | T,
): Promise<T> {
  const span = telemetry.tracer.startSpan(
    name,
    { kind: SpanKind.INTERNAL, attributes: { 'websocket.name': socket } },
    parent,
  )
  try {
    return await runInContext(trace.setSpan(parent, span), run)
  } catch (error) {
    span.setAttribute('error.type', error instanceof Error ? error.name : 'Error')
    span.setStatus({ code: SpanStatusCode.ERROR })
    throw error
  } finally {
    span.end()
  }
}

export function tracedSocket(name: string, telemetryOf?: WebsocketTelemetry): MiddlewareHandler {
  return async (c, next) => {
    c.set('socketName', name)
    const telemetry = telemetryOf ? telemetryOf() : getTelemetry(${node ? '' : 'c.env'})
    if (!telemetry?.enabled) return next()
    await inSpan(telemetry, \`websocket upgrade \${name}\`, name, activeContext(), next)
  }
}

export async function traceWebsocketMessage<T>(
  telemetry: WebsocketTelemetry | undefined,
  name: string,
  parent: Context | undefined,
  run: () => Promise<T> | T,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<T> {
  const active = telemetry?.()
  if (!active?.enabled) return run()
  try {
    return await inSpan(active, \`websocket message \${name}\`, name, parent ?? activeContext(), run)
  } finally {
    if (FLUSH_AFTER_MESSAGE) {
      const flushing = active.flush()
      if (waitUntil) waitUntil(flushing)
    }
  }
}
${
  durable
    ? `
export function injectUpgradeTrace(headers: Headers) {
  headers.delete('traceparent')
  headers.delete('tracestate')
  const carrier = injectTraceContext(activeContext())
  if (carrier) headers.set('traceparent', carrier.traceparent)
}

export const upgradeTraceOf = (headers: Headers): TraceCarrier | undefined =>
  parseTraceCarrier({ traceparent: headers.get('traceparent')?.slice(0, 55) })
`
    : ''
}`
}

export const websocketTracingTestFile = (manifest: Manifest) => {
  const durable = isDurable(manifest)
  return `import { ROOT_CONTEXT, SpanKind, trace } from '@opentelemetry/api'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { SocketDefinition } from '../ports/websocket.port'
import { createSocketSession } from '../websocket/session'
import { createRecordingTelemetry, parentSpanId } from './memory-exporter'
import { activeContext, runInContext } from './tracing'
${
  durable
    ? `import {
  injectUpgradeTrace,
  tracedSocket,
  traceWebsocketMessage,
  upgradeTraceOf,
} from './websocket'`
    : "import { tracedSocket, traceWebsocketMessage } from './websocket'"
}

const definition = (handler: () => Promise<void> | void): SocketDefinition<z.ZodType, unknown> => ({
  inbound: z.object({ type: z.literal('ping') }),
  onMessage: handler,
})

const raw = { send: () => {}, close: () => {} }

describe('websocket spans', () => {
  it('records a span per handled message under the given parent', async () => {
    const { telemetry, named } = createRecordingTelemetry()
    const upgrade = telemetry.tracer.startSpan('upgrade')
    const session = createSocketSession(
      definition(() => {}),
      raw,
      { env: {} },
      {
        name: 'chat',
        telemetry: () => telemetry,
        parent: trace.setSpan(ROOT_CONTEXT, upgrade),
      },
    )

    await session.message(JSON.stringify({ type: 'ping' }))
    upgrade.end()
    await telemetry.flush()

    const message = named('websocket message chat')
    expect(message?.kind).toBe(SpanKind.INTERNAL)
    expect(message?.attributes['websocket.name']).toBe('chat')
    expect(parentSpanId(message)).toBe(upgrade.spanContext().spanId)
  })

  it('skips rejected frames and never records frame contents', async () => {
    const { telemetry, spans } = createRecordingTelemetry()
    const session = createSocketSession(
      definition(() => {}),
      raw,
      { env: {} },
      {
        name: 'chat',
        telemetry: () => telemetry,
      },
    )

    await session.message('secret-frame')
    await session.message(JSON.stringify({ type: 'secret-type' }))
    await session.message(JSON.stringify({ type: 'ping' }))
    await telemetry.flush()

    expect(spans.map((span) => span.name)).toEqual(['websocket message chat'])
    expect(JSON.stringify(spans.map((span) => [span.attributes, span.events]))).not.toContain(
      'secret',
    )
  })

  it('marks a failing handler without leaking its message', async () => {
    const { telemetry, spans } = createRecordingTelemetry()
    const session = createSocketSession(
      definition(() => {
        throw new Error('secret-token')
      }),
      raw,
      { env: {} },
      { name: 'chat', telemetry: () => telemetry },
    )

    await session.message(JSON.stringify({ type: 'ping' }))
    await telemetry.flush()

    expect(spans[0]?.status.code).toBe(2)
    expect(spans[0]?.attributes['error.type']).toBe('Error')
    expect(JSON.stringify(spans[0]?.attributes)).not.toContain('secret-token')
  })

  it('exposes the message span to the handler', async () => {
    const { telemetry, named } = createRecordingTelemetry()

    await traceWebsocketMessage(
      () => telemetry,
      'chat',
      undefined,
      async () => {
        telemetry.tracer.startSpan('inner', {}, activeContext()).end()
      },
    )
    await telemetry.flush()

    expect(parentSpanId(named('inner'))).toBe(named('websocket message chat')?.spanContext().spanId)
  })

  it('runs the handler untouched without telemetry', async () => {
    expect(await traceWebsocketMessage(undefined, 'chat', undefined, async () => 'done')).toBe(
      'done',
    )
  })

  it('traces the upgrade under the active span and names the socket', async () => {
    const { telemetry, named } = createRecordingTelemetry()
    const app = new Hono<{ Variables: { socketName: string } }>()
    let name: string | undefined
    app.get(
      '/ws/chat',
      tracedSocket('chat', () => telemetry),
      (c) => {
        name = c.get('socketName')
        return c.text('ok')
      },
    )
    const request = telemetry.tracer.startSpan('request')

    await runInContext(trace.setSpan(ROOT_CONTEXT, request), () => app.request('/ws/chat'))
    request.end()
    await telemetry.flush()

    expect(name).toBe('chat')
    expect(parentSpanId(named('websocket upgrade chat'))).toBe(
      named('request')?.spanContext().spanId,
    )
  })${
    durable
      ? `

  it('carries the upgrade trace to the room and back', async () => {
    const { telemetry, named } = createRecordingTelemetry()
    const upgrade = telemetry.tracer.startSpan('upgrade')
    const headers = new Headers({ traceparent: 'client-supplied', tracestate: 'a=client' })

    runInContext(trace.setSpan(ROOT_CONTEXT, upgrade), () => injectUpgradeTrace(headers))
    const carrier = upgradeTraceOf(headers)
    upgrade.end()
    await telemetry.flush()

    expect(carrier?.traceparent).toContain(named('upgrade')?.spanContext().traceId ?? 'missing')
    expect(headers.has('tracestate')).toBe(false)
    expect(upgradeTraceOf(new Headers())).toBeUndefined()
    expect(
      upgradeTraceOf(new Headers({ traceparent: 'x'.repeat(5000) }))?.traceparent,
    ).toHaveLength(55)
  })`
      : ''
  }
})
`
}

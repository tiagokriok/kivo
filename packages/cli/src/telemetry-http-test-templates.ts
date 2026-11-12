import type { Manifest } from './manifest.js'

export const httpTracingTestFile = (manifest: Manifest) => {
  const resilient = Boolean(manifest.capabilities.resilience)
  const plain = resilient ? ', retry: false, breaker: false' : ''
  return `import { ROOT_CONTEXT, SpanKind, trace } from '@opentelemetry/api'
import { describe, expect, it } from 'vitest'
import { createFetchHttpClient } from '../adapters/fetch-http.adapter'
import { createRecordingTelemetry, parentSpanId } from './memory-exporter'
import { runInContext } from './tracing'

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-0[01]$/

function upstream(status = 200) {
  const headers: Headers[] = []
  const fetchStub: typeof fetch = async (_input, init) => {
    headers.push(new Headers(init?.headers))
    return Response.json({ ok: true }, { status })
  }
  return { headers, fetchStub }
}

describe('http client spans', () => {
  it('traces the call under the active span and sends its context upstream', async () => {
    const { telemetry, named } = createRecordingTelemetry()
    const { headers, fetchStub } = upstream()
    const http = createFetchHttpClient({ fetch: fetchStub, telemetry })
    const request = telemetry.tracer.startSpan('request')

    await runInContext(trace.setSpan(ROOT_CONTEXT, request), () =>
      http.get('https://api.test/users', { query: { token: 'secret-token' } }),
    )
    request.end()
    await telemetry.flush()

    const call = named('GET api.test')
    const sent = TRACEPARENT.exec(headers[0]?.get('traceparent') ?? '')
    expect(call?.kind).toBe(SpanKind.CLIENT)
    expect(call?.attributes['http.request.method']).toBe('GET')
    expect(call?.attributes['server.address']).toBe('api.test')
    expect(call?.attributes['http.response.status_code']).toBe(200)
    expect(parentSpanId(call)).toBe(named('request')?.spanContext().spanId)
    expect(sent?.[1]).toBe(call?.spanContext().traceId)
    expect(sent?.[2]).toBe(call?.spanContext().spanId)
    expect(JSON.stringify(call?.attributes)).not.toContain('secret-token')
  })

  it('starts a trace of its own outside any span', async () => {
    const { telemetry, named } = createRecordingTelemetry()
    const { fetchStub } = upstream()

    await createFetchHttpClient({ fetch: fetchStub, telemetry }).get('https://api.test/a')
    await telemetry.flush()

    expect(parentSpanId(named('GET api.test'))).toBeUndefined()
  })

  it('marks failed calls without leaking the url or the message', async () => {
    const { telemetry, spans } = createRecordingTelemetry()
    const down = upstream(503)
    const broken: typeof fetch = async () => {
      throw new TypeError('secret-token')
    }

    await createFetchHttpClient({ fetch: down.fetchStub, telemetry${plain} })
      .get('https://api.test/a')
      .catch(() => undefined)
    await createFetchHttpClient({ fetch: broken, telemetry${plain} })
      .post('https://api.test/b?token=secret-token', {})
      .catch(() => undefined)
    await telemetry.flush()

    const [status, network] = spans
    expect(status?.status.code).toBe(2)
    expect(status?.attributes['http.response.status_code']).toBe(503)
    expect(status?.attributes['error.type']).toBe('http_status')
    expect(network?.status.code).toBe(2)
    expect(network?.attributes['error.type']).toBe('network')
    expect(JSON.stringify(spans.map((span) => [span.name, span.attributes]))).not.toContain(
      'secret-token',
    )
  })

  it('resolves telemetry lazily', async () => {
    const { telemetry, named } = createRecordingTelemetry()
    const { headers, fetchStub } = upstream()
    let current: typeof telemetry | undefined
    const http = createFetchHttpClient({ fetch: fetchStub, telemetry: () => current })

    await http.get('https://api.test/a')
    current = telemetry
    await http.get('https://api.test/b')
    await telemetry.flush()

    expect(headers[0]?.has('traceparent')).toBe(false)
    expect(headers[1]?.has('traceparent')).toBe(true)
    expect(named('GET api.test')).toBeDefined()
  })

  it('sends no trace context when telemetry is off', async () => {
    const { headers, fetchStub } = upstream()

    await createFetchHttpClient({ fetch: fetchStub }).get('https://api.test/a')

    expect(headers[0]?.has('traceparent')).toBe(false)
  })${
    resilient
      ? `

  it('records one span per logical call and reuses its context on every retry', async () => {
    const { telemetry, spans } = createRecordingTelemetry()
    const seen: Headers[] = []
    let calls = 0
    const flaky: typeof fetch = async (_input, init) => {
      seen.push(new Headers(init?.headers))
      return ++calls < 3 ? new Response('busy', { status: 503 }) : Response.json({ ok: true })
    }
    const http = createFetchHttpClient({
      fetch: flaky,
      telemetry,
      retry: { baseDelayMs: 1, maxDelayMs: 2 },
      breaker: false,
    })

    await http.get('https://api.test/a')
    await telemetry.flush()

    expect(seen).toHaveLength(3)
    expect(new Set(seen.map((headers) => headers.get('traceparent'))).size).toBe(1)
    expect(spans).toHaveLength(1)
    expect(spans[0]?.status.code).toBe(0)
    expect(spans[0]?.attributes['http.response.status_code']).toBe(200)
  })

  it('marks a call rejected by an open circuit', async () => {
    const { telemetry, spans } = createRecordingTelemetry()
    const { fetchStub } = upstream(500)
    const http = createFetchHttpClient({
      fetch: fetchStub,
      telemetry,
      retry: false,
      breaker: { failureThreshold: 1, coolDownMs: 60_000 },
    })

    await http.get('https://api.test/a').catch(() => undefined)
    await http.get('https://api.test/a').catch(() => undefined)
    await telemetry.flush()

    expect(spans.map((span) => span.attributes['error.type'])).toEqual([
      'http_status',
      'circuit_open',
    ])
  })`
      : ''
  }
})
`
}

import type { Manifest } from './manifest.js'
import { isTraced } from './telemetry-async-templates.js'
import { httpTracingTestFile } from './telemetry-http-test-templates.js'

export const TELEMETRY_HTTP_PATH = 'src/shared/telemetry/http.ts'
export const TELEMETRY_HTTP_TEST_PATH = 'src/shared/telemetry/http.test.ts'

export const tracesHttp = (manifest: Manifest) =>
  isTraced(manifest) && Boolean(manifest.capabilities.http)

export const httpTracingFiles = (manifest: Manifest): Record<string, string> =>
  tracesHttp(manifest)
    ? {
        [TELEMETRY_HTTP_PATH]: httpTracingFile(),
        [TELEMETRY_HTTP_TEST_PATH]: httpTracingTestFile(manifest),
      }
    : {}

export const httpTracingFile =
  () => `import { type Span, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api'
import type { Telemetry } from '../ports/telemetry.port'
import { activeContext, injectTraceContext, runInContext } from './tracing'

const clientSpans = new WeakSet<Span>()

export type HttpTelemetry = Telemetry | (() => Telemetry | undefined)

export const resolveHttpTelemetry = (telemetry: HttpTelemetry | undefined) =>
  typeof telemetry === 'function' ? telemetry() : telemetry

export function injectTraceHeaders(headers: Headers) {
  const carrier = injectTraceContext(activeContext())
  if (!carrier) return
  headers.set('traceparent', carrier.traceparent)
  if (carrier.tracestate) headers.set('tracestate', carrier.tracestate)
}

export function recordHttpStatus(status: number) {
  const span = trace.getSpan(activeContext())
  if (span && clientSpans.has(span)) span.setAttribute('http.response.status_code', status)
}

function hostOf(url: string) {
  try {
    return new URL(url).host
  } catch {
    return undefined
  }
}

const errorType = (error: unknown) => {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const { code } = error
    if (typeof code === 'string') return code
  }
  return error instanceof Error ? error.name : 'Error'
}

export async function traceHttpCall<T>(
  telemetry: Telemetry | undefined,
  method: string,
  url: string,
  run: () => Promise<T>,
): Promise<T> {
  if (!telemetry?.enabled) return run()
  const host = hostOf(url)
  const parent = activeContext()
  const span = telemetry.tracer.startSpan(
    host ? \`\${method} \${host}\` : method,
    {
      kind: SpanKind.CLIENT,
      attributes: {
        'http.request.method': method,
        ...(host ? { 'server.address': host } : {}),
      },
    },
    parent,
  )
  clientSpans.add(span)
  try {
    return await runInContext(trace.setSpan(parent, span), run)
  } catch (error) {
    span.setAttribute('error.type', errorType(error))
    span.setStatus({ code: SpanStatusCode.ERROR })
    throw error
  } finally {
    span.end()
  }
}
`

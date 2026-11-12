import type { Manifest } from './manifest.js'
import { isTraced } from './telemetry-async-templates.js'

export const TELEMETRY_LOG_CONTEXT_PATH = 'src/shared/telemetry/log-context.ts'
export const TELEMETRY_LOG_CONTEXT_TEST_PATH = 'src/shared/telemetry/log-context.test.ts'

export const loggerTraceFiles = (
  manifest: Manifest,
  provider: 'console' | 'pino',
): Record<string, string> =>
  isTraced(manifest)
    ? {
        [TELEMETRY_LOG_CONTEXT_PATH]: logContextFile(),
        [TELEMETRY_LOG_CONTEXT_TEST_PATH]: logContextTestFile(provider),
      }
    : {}

export const logContextFile = () => `import { trace } from '@opentelemetry/api'
import { activeContext } from './tracing'

export type TraceFields = { trace_id?: string; span_id?: string }

export function traceFields(): TraceFields {
  const spanContext = trace.getSpanContext(activeContext())
  if (!spanContext || !trace.isSpanContextValid(spanContext)) return {}
  return { trace_id: spanContext.traceId, span_id: spanContext.spanId }
}
`

const consoleCase = `  it('adds the active trace to console log lines', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    const { telemetry } = createRecordingTelemetry()
    const span = telemetry.tracer.startSpan('request')
    const logger = createConsoleLogger()

    runInContext(trace.setSpan(ROOT_CONTEXT, span), () => logger.info('inside', { a: 1 }))
    logger.info('outside')

    const [inside, outside] = info.mock.calls.map(([line]) => JSON.parse(String(line)))
    expect(inside).toMatchObject({
      message: 'inside',
      a: 1,
      trace_id: span.spanContext().traceId,
      span_id: span.spanContext().spanId,
    })
    expect(outside).not.toHaveProperty('trace_id')
    expect(outside).not.toHaveProperty('span_id')
    info.mockRestore()
  })
`

const pinoCase = `  it('adds the active trace to pino log lines', () => {
    const { telemetry } = createRecordingTelemetry()
    const span = telemetry.tracer.startSpan('request')
    const lines: string[] = []
    const logger = createPinoLogger({ write: (line: string) => void lines.push(line) })

    runInContext(trace.setSpan(ROOT_CONTEXT, span), () => logger.info('inside', { a: 1 }))
    logger.info('outside')

    const [inside, outside] = lines.map((line) => JSON.parse(line))
    expect(inside).toMatchObject({
      message: 'inside',
      a: 1,
      trace_id: span.spanContext().traceId,
      span_id: span.spanContext().spanId,
    })
    expect(outside).not.toHaveProperty('trace_id')
    expect(outside).not.toHaveProperty('span_id')
  })
`

export const logContextTestFile = (provider: 'console' | 'pino') => {
  const pino = provider === 'pino'
  return `import { ROOT_CONTEXT, trace } from '@opentelemetry/api'
import { describe, expect, it${pino ? '' : ', vi'} } from 'vitest'
${
  pino
    ? "import { createPinoLogger } from '../adapters/pino-logger.adapter'"
    : "import { createConsoleLogger } from '../adapters/console-logger.adapter'"
}
import { traceFields } from './log-context'
import { createRecordingTelemetry } from './memory-exporter'
import { runInContext } from './tracing'

describe('traceFields', () => {
  it('has no fields without an active span', () => {
    expect(traceFields()).toEqual({})
  })

  it('returns the ids of the active span', () => {
    const { telemetry } = createRecordingTelemetry()
    const span = telemetry.tracer.startSpan('request')

    const fields = runInContext(trace.setSpan(ROOT_CONTEXT, span), traceFields)

    expect(fields).toEqual({
      trace_id: span.spanContext().traceId,
      span_id: span.spanContext().spanId,
    })
  })
})

describe('logger correlation', () => {
${pino ? pinoCase : consoleCase}})
`
}

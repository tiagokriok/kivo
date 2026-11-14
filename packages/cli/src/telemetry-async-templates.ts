import type { Manifest } from './manifest.js'

export const TELEMETRY_TRACING_PATH = 'src/shared/telemetry/tracing.ts'
export const TELEMETRY_TRACING_TEST_PATH = 'src/shared/telemetry/tracing.test.ts'
export const TELEMETRY_MEMORY_EXPORTER_PATH = 'src/shared/telemetry/memory-exporter.ts'
export const ASYNC_HOOKS_TYPES_PATH = 'src/shared/telemetry/async-hooks.d.ts'

export const isTraced = (manifest: Manifest) => Boolean(manifest.capabilities.telemetry)

export const tracesAsyncWork = (manifest: Manifest) =>
  isTraced(manifest) &&
  Boolean(
    manifest.capabilities.queue ||
      manifest.capabilities.scheduler ||
      manifest.capabilities.events ||
      manifest.capabilities.http ||
      manifest.capabilities.logger ||
      manifest.capabilities.websocket ||
      manifest.capabilities.ai ||
      manifest.capabilities.mcp,
  )

export const ASYNC_LOCAL_STORAGE_HINT =
  'wrangler.jsonc: REQUIRED, add "compatibility_flags": ["nodejs_als"] (or "nodejs_compat"). The CLI does not edit wrangler.jsonc and without the flag the Worker fails to start (node:async_hooks cannot be resolved), telemetry needs AsyncLocalStorage to keep the request trace across async work'

export const tracingAsyncHints = (manifest: Manifest) =>
  tracesAsyncWork(manifest) && manifest.runtime === 'cloudflare-workers'
    ? [ASYNC_LOCAL_STORAGE_HINT]
    : []

export const asyncHooksTypes = () => `declare module 'node:async_hooks' {
  export class AsyncLocalStorage<T> {
    getStore(): T | undefined
    run<R>(store: T, callback: () => R): R
  }
}
`

export const tracingFiles = (manifest: Manifest): Record<string, string> =>
  tracesAsyncWork(manifest)
    ? {
        [TELEMETRY_TRACING_PATH]: tracingFile(),
        [TELEMETRY_TRACING_TEST_PATH]: tracingTestFile(),
        [TELEMETRY_MEMORY_EXPORTER_PATH]: memoryExporterFile(),
        ...(manifest.runtime === 'cloudflare-workers'
          ? { [ASYNC_HOOKS_TYPES_PATH]: asyncHooksTypes() }
          : {}),
      }
    : {}

export const tracingFile = () => `import { AsyncLocalStorage } from 'node:async_hooks'
import {
  type Context,
  ROOT_CONTEXT,
  SpanKind,
  type SpanOptions,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api'
import { W3CTraceContextPropagator } from '@opentelemetry/core'
import { z } from 'zod'
import type { Telemetry } from '../ports/telemetry.port'

const storage = new AsyncLocalStorage<Context>()

export const activeContext = (): Context => storage.getStore() ?? ROOT_CONTEXT

export const runInContext = <T>(ctx: Context, fn: () => T): T => storage.run(ctx, fn)

export const traceCarrierSchema = z.object({
  traceparent: z.string(),
  tracestate: z.string().optional(),
})

export type TraceCarrier = z.infer<typeof traceCarrierSchema>

export function parseTraceCarrier(value: unknown): TraceCarrier | undefined {
  const parsed = traceCarrierSchema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

export function parseTraceMetadata(metadata: string | undefined): TraceCarrier | undefined {
  if (!metadata) return undefined
  try {
    return parseTraceCarrier(JSON.parse(metadata))
  } catch {
    return undefined
  }
}

const propagator = new W3CTraceContextPropagator()

const setter = {
  set: (carrier: Record<string, string>, key: string, value: string) => {
    carrier[key] = value
  },
}

const getter = {
  keys: (carrier: TraceCarrier) => Object.keys(carrier),
  get: (carrier: TraceCarrier, key: string) => (carrier as Record<string, string>)[key],
}

export function injectTraceContext(ctx: Context): TraceCarrier | undefined {
  const carrier: Record<string, string> = {}
  propagator.inject(ctx, carrier, setter)
  return parseTraceCarrier(carrier)
}

export const extractTraceContext = (carrier: TraceCarrier | undefined): Context =>
  carrier ? propagator.extract(ROOT_CONTEXT, carrier, getter) : ROOT_CONTEXT

async function inSpan<T>(
  telemetry: Telemetry,
  name: string,
  options: SpanOptions,
  parent: Context,
  run: (ctx: Context) => T | PromiseLike<T>,
): Promise<T> {
  const span = telemetry.tracer.startSpan(name, options, parent)
  const spanContext = trace.setSpan(parent, span)
  try {
    return await runInContext(spanContext, () => run(spanContext))
  } catch (error) {
    span.setAttribute('error.type', error instanceof Error ? error.name : 'Error')
    span.setStatus({ code: SpanStatusCode.ERROR })
    throw error
  } finally {
    span.end()
  }
}

export async function traceEnqueue<T>(
  telemetry: Telemetry | undefined,
  job: string,
  send: (trace?: TraceCarrier) => Promise<T>,
): Promise<T> {
  if (!telemetry?.enabled) return send()
  return inSpan(
    telemetry,
    \`enqueue \${job}\`,
    {
      kind: SpanKind.PRODUCER,
      attributes: { 'messaging.operation.type': 'publish', 'messaging.destination.name': job },
    },
    activeContext(),
    (ctx) => send(injectTraceContext(ctx)),
  )
}

export async function traceConsume<T>(
  telemetry: Telemetry | undefined,
  job: string,
  carrier: TraceCarrier | undefined,
  run: () => T | PromiseLike<T>,
): Promise<T> {
  if (!telemetry?.enabled) return run()
  return inSpan(
    telemetry,
    \`consume \${job}\`,
    {
      kind: SpanKind.CONSUMER,
      attributes: { 'messaging.operation.type': 'process', 'messaging.destination.name': job },
    },
    extractTraceContext(carrier),
    run,
  )
}

export async function traceTask<T>(
  telemetry: Telemetry | undefined,
  task: string,
  run: () => T | PromiseLike<T>,
): Promise<T> {
  if (!telemetry?.enabled) return run()
  return inSpan(
    telemetry,
    \`schedule \${task}\`,
    { kind: SpanKind.INTERNAL, attributes: { 'kivo.schedule': task } },
    ROOT_CONTEXT,
    run,
  )
}

export async function traceListener<T>(
  telemetry: Telemetry | undefined,
  event: string,
  run: () => T | PromiseLike<T>,
): Promise<T> {
  if (!telemetry?.enabled) return run()
  return inSpan(
    telemetry,
    \`listen \${event}\`,
    { kind: SpanKind.INTERNAL, attributes: { 'kivo.event': event } },
    activeContext(),
    run,
  )
}
`

export const memoryExporterFile = () => `import { ExportResultCode } from '@opentelemetry/core'
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace'
import { createTelemetry } from '../adapters/otel-telemetry.adapter'

export function createRecordingTelemetry() {
  const spans: ReadableSpan[] = []
  const exporter: SpanExporter = {
    export: (batch, done) => {
      spans.push(...batch)
      done({ code: ExportResultCode.SUCCESS })
    },
    shutdown: async () => {},
  }
  const telemetry = createTelemetry(
    { endpoint: undefined, headers: {}, serviceName: 'test', samplingRatio: 1 },
    { exporter },
  )
  const named = (name: string) => spans.find((span) => span.name === name)
  return { telemetry, spans, named }
}

export const parentSpanId = (span: ReadableSpan | undefined) => span?.parentSpanContext?.spanId
`

export const tracingTestFile =
  () => `import { ROOT_CONTEXT, SpanKind, trace } from '@opentelemetry/api'
import { describe, expect, it, vi } from 'vitest'
import { createTelemetry } from '../adapters/otel-telemetry.adapter'
import type { Telemetry } from '../ports/telemetry.port'
import { createRecordingTelemetry, parentSpanId } from './memory-exporter'
import {
  activeContext,
  extractTraceContext,
  injectTraceContext,
  parseTraceCarrier,
  parseTraceMetadata,
  runInContext,
  traceConsume,
  traceEnqueue,
  traceListener,
  traceTask,
} from './tracing'

describe('trace context carrier', () => {
  it('round trips through inject and extract', async () => {
    const { telemetry, named } = createRecordingTelemetry()
    const span = telemetry.tracer.startSpan('origin')

    const carrier = injectTraceContext(trace.setSpan(ROOT_CONTEXT, span))
    const extracted = trace.getSpanContext(extractTraceContext(carrier))
    span.end()
    await telemetry.flush()

    expect(extracted?.traceId).toBe(named('origin')?.spanContext().traceId)
    expect(extracted?.spanId).toBe(named('origin')?.spanContext().spanId)
  })

  it('has nothing to inject without an active span', () => {
    expect(injectTraceContext(ROOT_CONTEXT)).toBeUndefined()
    expect(trace.getSpanContext(extractTraceContext(undefined))).toBeUndefined()
  })

  it.each([undefined, '', 'not json', '{}', '[]', '{"traceparent":1}'])(
    'ignores unusable carrier metadata %j',
    (metadata) => {
      expect(parseTraceMetadata(metadata)).toBeUndefined()
    },
  )

  it('keeps a valid carrier and drops anything else', () => {
    const carrier = { traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' }

    expect(parseTraceCarrier(carrier)).toEqual(carrier)
    expect(parseTraceMetadata(JSON.stringify(carrier))).toEqual(carrier)
    expect(parseTraceCarrier({ traceparent: 7 })).toBeUndefined()
  })
})

describe('async spans', () => {
  it('links consume to enqueue and enqueue to the surrounding span', async () => {
    const { telemetry, named } = createRecordingTelemetry()
    const request = telemetry.tracer.startSpan('request')
    let carrier: ReturnType<typeof injectTraceContext>

    await runInContext(trace.setSpan(ROOT_CONTEXT, request), () =>
      traceEnqueue(telemetry, 'greet', async (sent) => {
        carrier = sent
      }),
    )
    await traceConsume(telemetry, 'greet', carrier, async () => {})
    request.end()
    await telemetry.flush()

    const enqueue = named('enqueue greet')
    const consume = named('consume greet')
    expect(enqueue?.kind).toBe(SpanKind.PRODUCER)
    expect(consume?.kind).toBe(SpanKind.CONSUMER)
    expect(parentSpanId(enqueue)).toBe(named('request')?.spanContext().spanId)
    expect(parentSpanId(consume)).toBe(enqueue?.spanContext().spanId)
    expect(consume?.spanContext().traceId).toBe(named('request')?.spanContext().traceId)
  })

  it('starts a new trace when the message carries none', async () => {
    const { telemetry, named } = createRecordingTelemetry()

    await traceConsume(telemetry, 'greet', undefined, async () => {})
    await telemetry.flush()

    expect(parentSpanId(named('consume greet'))).toBeUndefined()
  })

  it('starts a scheduled task as its own trace even inside another span', async () => {
    const { telemetry, named } = createRecordingTelemetry()
    const outer = telemetry.tracer.startSpan('outer')

    await runInContext(trace.setSpan(ROOT_CONTEXT, outer), () =>
      traceTask(telemetry, 'tick', async () => {}),
    )
    outer.end()
    await telemetry.flush()

    expect(parentSpanId(named('schedule tick'))).toBeUndefined()
    expect(named('schedule tick')?.spanContext().traceId).not.toBe(
      named('outer')?.spanContext().traceId,
    )
  })

  it('nests a listener under the surrounding span', async () => {
    const { telemetry, named } = createRecordingTelemetry()
    const request = telemetry.tracer.startSpan('request')

    await runInContext(trace.setSpan(ROOT_CONTEXT, request), () =>
      traceListener(telemetry, 'user-created', async () => {}),
    )
    request.end()
    await telemetry.flush()

    expect(parentSpanId(named('listen user-created'))).toBe(named('request')?.spanContext().spanId)
  })

  it('exposes the span to the running work so nested spans attach to it', async () => {
    const { telemetry, named } = createRecordingTelemetry()

    await traceTask(telemetry, 'tick', async () => {
      telemetry.tracer.startSpan('inner', {}, activeContext()).end()
      await traceEnqueue(telemetry, 'greet', async () => {})
    })
    await telemetry.flush()

    expect(parentSpanId(named('inner'))).toBe(named('schedule tick')?.spanContext().spanId)
    expect(parentSpanId(named('enqueue greet'))).toBe(named('schedule tick')?.spanContext().spanId)
  })

  it.each([
    ['enqueue', (telemetry: Telemetry) => traceEnqueue(telemetry, 'greet', fail)],
    ['consume', (telemetry: Telemetry) => traceConsume(telemetry, 'greet', undefined, fail)],
    ['schedule', (telemetry: Telemetry) => traceTask(telemetry, 'tick', fail)],
    ['listen', (telemetry: Telemetry) => traceListener(telemetry, 'evt', fail)],
  ])('marks a failing %s span without leaking the message', async (kind, trace) => {
    const { telemetry, spans } = createRecordingTelemetry()

    await expect(trace(telemetry)).rejects.toThrow('secret-token')
    await telemetry.flush()

    const span = spans.find((candidate) => candidate.name.startsWith(kind))
    expect(span?.status.code).toBe(2)
    expect(JSON.stringify(span?.attributes)).not.toContain('secret-token')
  })

  it('runs the work untouched when telemetry is disabled', async () => {
    const disabled = createTelemetry({
      endpoint: undefined,
      headers: {},
      serviceName: 'test',
      samplingRatio: 1,
    })
    const work = vi.fn(async () => 'done')

    expect(await traceConsume(disabled, 'greet', undefined, work)).toBe('done')
    expect(await traceTask(undefined, 'tick', work)).toBe('done')
    expect(await traceEnqueue(disabled, 'greet', async (sent) => sent)).toBeUndefined()
  })
})

async function fail(): Promise<never> {
  throw new Error('secret-token')
}
`

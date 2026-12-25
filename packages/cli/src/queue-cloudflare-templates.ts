import type { Manifest } from './manifest.js'
import { QUEUE_CLIENT_PATH } from './queue-templates.js'
import { isTraced } from './telemetry-async-templates.js'

export const CLOUDFLARE_QUEUE_ADAPTER_PATH = 'src/shared/adapters/cloudflare-queue.adapter.ts'
export const CLOUDFLARE_QUEUE_TEST_PATH = 'src/shared/adapters/cloudflare-queue.adapter.test.ts'
export const CLOUDFLARE_QUEUE_TRACING_TEST_PATH =
  'src/shared/adapters/cloudflare-queue.tracing.test.ts'
export const CLOUDFLARE_QUEUE_DEFAULT_BINDING = 'QUEUE'
export const CLOUDFLARE_QUEUE_DEFAULT_NAME = 'jobs'

export const cloudflareQueueAdapter = (traced = false) => `import { z } from 'zod'
import type { JobMap, JobScope, Queue } from '../ports/queue.port'${traced ? "\nimport type { Telemetry } from '../ports/telemetry.port'" : ''}
import { assertJobPayload, dispatchJob, InvalidJobPayloadError } from '../queue/dispatch'${traced ? "\nimport {\n  parseTraceCarrier,\n  type TraceCarrier,\n  traceConsume,\n  traceEnqueue,\n} from '../telemetry/tracing'" : ''}

export type QueueProducer = {
  send(message: unknown): Promise<void>
}${traced ? '\n\nexport type JobEnvelope = { job: string; payload: unknown; trace?: TraceCarrier }' : ''}

export type QueueMessage = {
  readonly body: unknown
  readonly attempts: number
  ack(): void
  retry(options?: { delaySeconds?: number }): void
}

export type QueueBatch = {
  readonly messages: readonly QueueMessage[]
}

export type QueueLogger = {
  error(message: string, fields?: Record<string, unknown>): void
}

const consoleErrorLogger: QueueLogger = {
  error: (message, fields) => console.error(message, fields),
}

const envelopeSchema = z.object({
  job: z.string(),
  payload: z.unknown(),${traced ? '\n  trace: z.unknown().optional().transform(parseTraceCarrier),' : ''}
})

export const MAX_RETRY_DELAY_SECONDS = 600

export const exponentialRetryDelay = (attempts: number) =>
  Math.min(2 ** Math.max(attempts, 1), MAX_RETRY_DELAY_SECONDS)

${
  traced
    ? `export type QueueProducerOptions = { telemetry?: Telemetry }

export function createCloudflareQueue<J extends JobMap>(
  jobs: J,
  producer: QueueProducer,
  options: QueueProducerOptions = {},
): Queue<J> {
  return {
    async enqueue(job, payload) {
      assertJobPayload(jobs, job, payload)
      await traceEnqueue(options.telemetry, job, (trace) => {
        const envelope: JobEnvelope = trace ? { job, payload, trace } : { job, payload }
        return producer.send(envelope)
      })
    },
  }
}`
    : `export function createCloudflareQueue<J extends JobMap>(
  jobs: J,
  producer: QueueProducer,
): Queue<J> {
  return {
    async enqueue(job, payload) {
      assertJobPayload(jobs, job, payload)
      await producer.send({ job, payload })
    },
  }
}`
}

export type QueueConsumerOptions = {
  logger?: QueueLogger
  retryDelaySeconds?: (attempts: number) => number${traced ? '\n  telemetry?: Telemetry' : ''}
}

export function createQueueConsumer(jobs: JobMap, options: QueueConsumerOptions = {}) {
  const { logger = consoleErrorLogger, retryDelaySeconds = exponentialRetryDelay } = options

  return async (batch: QueueBatch, scope: JobScope): Promise<void> => {
    for (const message of batch.messages) {
      const envelope = envelopeSchema.safeParse(message.body)
      if (!envelope.success) {
        logger.error('queue message dropped', { reason: 'invalid envelope', body: message.body })
        message.ack()
        continue
      }
      const { job, payload${traced ? ', trace' : ''} } = envelope.data
      const ctx = { ...scope, attempt: message.attempts }
      try {
        ${traced ? 'await traceConsume(options.telemetry, job, trace, () =>\n          dispatchJob(jobs, job, payload, ctx),\n        )' : 'await dispatchJob(jobs, job, payload, ctx)'}
        message.ack()
      } catch (error) {
        logger.error('job failed', { job, attempts: message.attempts, error })
        if (error instanceof InvalidJobPayloadError) {
          message.ack()
          continue
        }
        message.retry({ delaySeconds: retryDelaySeconds(message.attempts) })
      }
    }
  }
}
`

export const cloudflareQueueTestFile = () => `import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  createCloudflareQueue,
  createQueueConsumer,
  exponentialRetryDelay,
  MAX_RETRY_DELAY_SECONDS,
  type QueueMessage,
} from './cloudflare-queue.adapter'

const schema = z.object({ id: z.string() })

const message = (body: unknown, attempts = 1) => {
  const ack = vi.fn()
  const retry = vi.fn()
  const value: QueueMessage = { body, attempts, ack, retry }
  return { value, ack, retry }
}

describe('cloudflare queue producer', () => {
  it('sends the job and payload to the binding', async () => {
    const producer = { send: vi.fn() }
    const queue = createCloudflareQueue({ greet: { schema, handler: vi.fn() } }, producer)

    await queue.enqueue('greet', { id: 'u1' })

    expect(producer.send).toHaveBeenCalledExactlyOnceWith({ job: 'greet', payload: { id: 'u1' } })
  })

  it('rejects an invalid payload or unknown job without sending', async () => {
    const producer = { send: vi.fn() }
    const queue = createCloudflareQueue({ greet: { schema, handler: vi.fn() } }, producer)

    await expect(queue.enqueue('greet', { id: 1 } as never)).rejects.toThrow()
    await expect(queue.enqueue('nope' as never, {} as never)).rejects.toThrow(/unknown job/)

    expect(producer.send).not.toHaveBeenCalled()
  })
})

describe('cloudflare queue consumer', () => {
  const scope = { env: { QUEUE: 'binding' }, enqueue: vi.fn() }

  it('runs the handler by job name and acks the message', async () => {
    const handler = vi.fn()
    const consume = createQueueConsumer({ greet: { schema, handler } })
    const ok = message({ job: 'greet', payload: { id: 'u1' } })

    await consume({ messages: [ok.value] }, scope)

    expect(handler).toHaveBeenCalledExactlyOnceWith({ id: 'u1' }, { ...scope, attempt: 1 })
    expect(ok.ack).toHaveBeenCalledOnce()
    expect(ok.retry).not.toHaveBeenCalled()
  })

  it('hands the handler the env and the delivery attempt', async () => {
    const handler = vi.fn()
    const consume = createQueueConsumer({ greet: { schema, handler } })
    const second = message({ job: 'greet', payload: { id: 'u1' } }, 2)

    await consume({ messages: [second.value] }, scope)

    expect(handler).toHaveBeenCalledExactlyOnceWith({ id: 'u1' }, { ...scope, attempt: 2 })
  })

  it('retries a failing message with backoff and keeps processing the batch', async () => {
    const logger = { error: vi.fn() }
    const healthy = vi.fn()
    const consume = createQueueConsumer(
      {
        failing: { schema, handler: vi.fn().mockRejectedValue(new Error('failure')) },
        healthy: { schema, handler: healthy },
      },
      { logger },
    )
    const bad = message({ job: 'failing', payload: { id: 'u1' } }, 3)
    const good = message({ job: 'healthy', payload: { id: 'u2' } })

    await consume({ messages: [bad.value, good.value] }, scope)

    expect(bad.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 8 })
    expect(bad.ack).not.toHaveBeenCalled()
    expect(good.ack).toHaveBeenCalledOnce()
    expect(healthy).toHaveBeenCalledOnce()
    expect(logger.error).toHaveBeenCalledOnce()
  })

  it('logs and acks an invalid payload, retries an unknown job', async () => {
    const logger = { error: vi.fn() }
    const consume = createQueueConsumer({ greet: { schema, handler: vi.fn() } }, { logger })
    const invalid = message({ job: 'greet', payload: { id: 1 } })
    const unknown = message({ job: 'nope', payload: {} })

    await consume({ messages: [invalid.value, unknown.value] }, scope)

    expect(invalid.ack).toHaveBeenCalledOnce()
    expect(invalid.retry).not.toHaveBeenCalled()
    expect(unknown.retry).toHaveBeenCalledOnce()
    expect(logger.error).toHaveBeenCalledTimes(2)
  })

  it('drops a message that is not a job envelope', async () => {
    const logger = { error: vi.fn() }
    const consume = createQueueConsumer({}, { logger })
    const stray = message('hello')

    await consume({ messages: [stray.value] }, scope)

    expect(stray.ack).toHaveBeenCalledOnce()
    expect(stray.retry).not.toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledOnce()
  })

  it('caps the default backoff', () => {
    expect(exponentialRetryDelay(1)).toBe(2)
    expect(exponentialRetryDelay(0)).toBe(2)
    expect(exponentialRetryDelay(50)).toBe(MAX_RETRY_DELAY_SECONDS)
  })
})
`

export const cloudflareQueueClientFile = (traced = false) => `import { z } from 'zod'
import { getConfig } from '../../config'
import { jobs } from '../../jobs.generated'
import {
  createCloudflareQueue,
  createQueueConsumer,
  type QueueProducer,
} from '../adapters/cloudflare-queue.adapter'
import type { JobMap, Queue } from '../ports/queue.port'${traced ? "\nimport { getTelemetry } from '../telemetry/client'" : ''}

const producerSchema = z.custom<QueueProducer>(
  (value) => typeof value === 'object' && value !== null && 'send' in value,
)

const queues = new WeakMap<object, Queue<typeof jobs>>()

export function getQueue(env: object = {}): Queue<typeof jobs> {
  const cached = queues.get(env)
  if (cached) return cached
  const { queueBinding } = getConfig(env)
  const binding = producerSchema.safeParse((env as Record<string, unknown>)[queueBinding])
  if (!binding.success) {
    throw new Error(
      \`Queue binding "\${queueBinding}" not found. Declare it under queues.producers in wrangler.jsonc\`,
    )
  }
  const queue = createCloudflareQueue(jobs, binding.data${traced ? ', { telemetry: getTelemetry(env) }' : ''})
  queues.set(env, queue)
  return queue
}

${
  traced
    ? `export const queueHandler: ExportedHandlerQueueHandler<CloudflareBindings> = async (batch, env) => {
  const queue = getQueue(env) as Queue<JobMap>
  const consume = createQueueConsumer(jobs, { telemetry: getTelemetry(env) })
  await consume(batch, { env, enqueue: (job, payload) => queue.enqueue(job, payload) })
}`
    : `const consume = createQueueConsumer(jobs)

export const queueHandler: ExportedHandlerQueueHandler<CloudflareBindings> = async (batch, env) => {
  const queue = getQueue(env) as Queue<JobMap>
  await consume(batch, { env, enqueue: (job, payload) => queue.enqueue(job, payload) })
}`
}
`

export const cloudflareQueueTracingTestFile =
  () => `import { ROOT_CONTEXT, trace } from '@opentelemetry/api'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createRecordingTelemetry, parentSpanId } from '../telemetry/memory-exporter'
import { runInContext } from '../telemetry/tracing'
import {
  createCloudflareQueue,
  createQueueConsumer,
  type QueueMessage,
} from './cloudflare-queue.adapter'

const schema = z.object({ id: z.string() })
const scope = { env: {}, enqueue: vi.fn() }

const message = (body: unknown) => {
  const ack = vi.fn()
  const value: QueueMessage = { body, attempts: 1, ack, retry: vi.fn() }
  return { value, ack }
}

describe('cloudflare queue tracing', () => {
  it('carries the trace in the envelope and continues it when consumed', async () => {
    const { telemetry, named } = createRecordingTelemetry()
    const handler = vi.fn()
    const jobs = { greet: { schema, handler } }
    const sent: unknown[] = []
    const queue = createCloudflareQueue(
      jobs,
      { send: async (body) => void sent.push(body) },
      { telemetry },
    )
    const consume = createQueueConsumer(jobs, { telemetry })
    const request = telemetry.tracer.startSpan('request')

    await runInContext(trace.setSpan(ROOT_CONTEXT, request), () =>
      queue.enqueue('greet', { id: 'u1' }),
    )
    const delivered = message(sent[0])
    await consume({ messages: [delivered.value] }, scope)
    request.end()
    await telemetry.flush()

    expect(handler).toHaveBeenCalledExactlyOnceWith({ id: 'u1' }, { ...scope, attempt: 1 })
    expect(delivered.ack).toHaveBeenCalledOnce()
    expect(parentSpanId(named('consume greet'))).toBe(named('enqueue greet')?.spanContext().spanId)
    expect(named('consume greet')?.spanContext().traceId).toBe(
      named('request')?.spanContext().traceId,
    )
  })

  it('keeps the plain envelope when telemetry is off', async () => {
    const sent: unknown[] = []
    const queue = createCloudflareQueue(
      { greet: { schema, handler: vi.fn() } },
      { send: async (body) => void sent.push(body) },
    )

    await queue.enqueue('greet', { id: 'u1' })

    expect(sent).toEqual([{ job: 'greet', payload: { id: 'u1' } }])
  })

  it('still runs messages without a usable trace', async () => {
    const { telemetry, named } = createRecordingTelemetry()
    const handler = vi.fn()
    const consume = createQueueConsumer({ greet: { schema, handler } }, { telemetry })
    const plain = message({ job: 'greet', payload: { id: 'u1' } })
    const garbled = message({ job: 'greet', payload: { id: 'u2' }, trace: { traceparent: 7 } })

    await consume({ messages: [plain.value, garbled.value] }, scope)
    await telemetry.flush()

    expect(handler).toHaveBeenCalledTimes(2)
    expect(plain.ack).toHaveBeenCalledOnce()
    expect(garbled.ack).toHaveBeenCalledOnce()
    expect(parentSpanId(named('consume greet'))).toBeUndefined()
  })
})
`

export const cloudflareQueueConfigSchema = () => `
    QUEUE_BINDING: z.preprocess(blankToUndefined, z.string().trim().min(1).default('${CLOUDFLARE_QUEUE_DEFAULT_BINDING}')),`

export const cloudflareQueueFiles = (manifest: Manifest): Record<string, string> => {
  const traced = isTraced(manifest)
  return {
    [CLOUDFLARE_QUEUE_ADAPTER_PATH]: cloudflareQueueAdapter(traced),
    [CLOUDFLARE_QUEUE_TEST_PATH]: cloudflareQueueTestFile(),
    [QUEUE_CLIENT_PATH]: cloudflareQueueClientFile(traced),
    ...(traced ? { [CLOUDFLARE_QUEUE_TRACING_TEST_PATH]: cloudflareQueueTracingTestFile() } : {}),
  }
}

export const cloudflareQueueConfigMapping = () => `
    queueBinding: env.QUEUE_BINDING,`

export const cloudflareQueueHints = () => [
  `wrangler.jsonc: add "queues": { "producers": [{ "binding": "${CLOUDFLARE_QUEUE_DEFAULT_BINDING}", "queue": "${CLOUDFLARE_QUEUE_DEFAULT_NAME}" }], "consumers": [{ "queue": "${CLOUDFLARE_QUEUE_DEFAULT_NAME}", "max_retries": 3, "dead_letter_queue": "${CLOUDFLARE_QUEUE_DEFAULT_NAME}-dlq" }] }, create them with: wrangler queues create ${CLOUDFLARE_QUEUE_DEFAULT_NAME} and wrangler queues create ${CLOUDFLARE_QUEUE_DEFAULT_NAME}-dlq`,
  `the producer binding name is read from QUEUE_BINDING (default ${CLOUDFLARE_QUEUE_DEFAULT_BINDING}); set it under "vars" in wrangler.jsonc if you use another name`,
  'queue: every job shares one queue and the managed queue handler dispatches by job name. Failed jobs are retried with exponential backoff (2s up to 10 minutes) until Cloudflare max_retries (default 3) is spent, then go to dead_letter_queue, or are dropped when none is set. Delivery is at least once, so make jobs idempotent. Payloads must be JSON',
  'queue: getQueue throws when the producer binding is missing. Job tests use the memory adapter directly',
]

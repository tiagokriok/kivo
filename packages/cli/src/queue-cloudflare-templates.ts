export const CLOUDFLARE_QUEUE_ADAPTER_PATH = 'src/shared/adapters/cloudflare-queue.adapter.ts'
export const CLOUDFLARE_QUEUE_TEST_PATH = 'src/shared/adapters/cloudflare-queue.adapter.test.ts'
export const CLOUDFLARE_QUEUE_DEFAULT_BINDING = 'QUEUE'
export const CLOUDFLARE_QUEUE_DEFAULT_NAME = 'jobs'

export const cloudflareQueueAdapter = () => `import { z } from 'zod'
import type { JobContext, JobMap, Queue } from '../ports/queue.port'
import { assertJobPayload, dispatchJob } from '../queue/dispatch'

export type QueueProducer = {
  send(message: unknown): Promise<void>
}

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

const envelopeSchema = z.object({ job: z.string(), payload: z.unknown() })

export const MAX_RETRY_DELAY_SECONDS = 600

export const exponentialRetryDelay = (attempts: number) =>
  Math.min(2 ** Math.max(attempts, 1), MAX_RETRY_DELAY_SECONDS)

export function createCloudflareQueue<J extends JobMap>(
  jobs: J,
  producer: QueueProducer,
): Queue<J> {
  return {
    async enqueue(job, payload) {
      assertJobPayload(jobs, job, payload)
      await producer.send({ job, payload })
    },
  }
}

export type QueueConsumerOptions = {
  logger?: QueueLogger
  retryDelaySeconds?: (attempts: number) => number
}

export function createQueueConsumer(jobs: JobMap, options: QueueConsumerOptions = {}) {
  const { logger = consoleErrorLogger, retryDelaySeconds = exponentialRetryDelay } = options

  return async (batch: QueueBatch, ctx: JobContext): Promise<void> => {
    for (const message of batch.messages) {
      const envelope = envelopeSchema.safeParse(message.body)
      if (!envelope.success) {
        logger.error('queue message dropped', { reason: 'invalid envelope', body: message.body })
        message.ack()
        continue
      }
      const { job, payload } = envelope.data
      try {
        await dispatchJob(jobs, job, payload, ctx)
        message.ack()
      } catch (error) {
        logger.error('job failed', { job, attempts: message.attempts, error })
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
  const ctx = { enqueue: vi.fn() }

  it('runs the handler by job name and acks the message', async () => {
    const handler = vi.fn()
    const consume = createQueueConsumer({ greet: { schema, handler } })
    const ok = message({ job: 'greet', payload: { id: 'u1' } })

    await consume({ messages: [ok.value] }, ctx)

    expect(handler).toHaveBeenCalledExactlyOnceWith({ id: 'u1' }, ctx)
    expect(ok.ack).toHaveBeenCalledOnce()
    expect(ok.retry).not.toHaveBeenCalled()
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

    await consume({ messages: [bad.value, good.value] }, ctx)

    expect(bad.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 8 })
    expect(bad.ack).not.toHaveBeenCalled()
    expect(good.ack).toHaveBeenCalledOnce()
    expect(healthy).toHaveBeenCalledOnce()
    expect(logger.error).toHaveBeenCalledOnce()
  })

  it('retries an invalid payload or unknown job so the dead letter queue can take it', async () => {
    const logger = { error: vi.fn() }
    const consume = createQueueConsumer({ greet: { schema, handler: vi.fn() } }, { logger })
    const invalid = message({ job: 'greet', payload: { id: 1 } })
    const unknown = message({ job: 'nope', payload: {} })

    await consume({ messages: [invalid.value, unknown.value] }, ctx)

    expect(invalid.retry).toHaveBeenCalledOnce()
    expect(unknown.retry).toHaveBeenCalledOnce()
  })

  it('drops a message that is not a job envelope', async () => {
    const logger = { error: vi.fn() }
    const consume = createQueueConsumer({}, { logger })
    const stray = message('hello')

    await consume({ messages: [stray.value] }, ctx)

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

export const cloudflareQueueClientFile = () => `import { z } from 'zod'
import { getConfig } from '../../config'
import { jobs } from '../../jobs.generated'
import {
  createCloudflareQueue,
  createQueueConsumer,
  type QueueProducer,
} from '../adapters/cloudflare-queue.adapter'
import { createMemoryQueue } from '../adapters/memory-queue.adapter'
import type { JobMap, Queue } from '../ports/queue.port'

const producerSchema = z.custom<QueueProducer>(
  (value) => typeof value === 'object' && value !== null && 'send' in value,
)

const queues = new WeakMap<object, Queue<typeof jobs>>()
let memoryQueue: Queue<typeof jobs> | undefined

export function getQueue(env: object = {}): Queue<typeof jobs> {
  const cached = queues.get(env)
  if (cached) return cached
  const { appEnv, queueBinding } = getConfig(env)
  const binding = producerSchema.safeParse((env as Record<string, unknown>)[queueBinding])
  if (!binding.success) {
    if (appEnv === 'production') {
      throw new Error(
        \`Queue binding "\${queueBinding}" not found. Declare it under queues.producers in wrangler.jsonc\`,
      )
    }
    memoryQueue ??= createMemoryQueue(jobs)
    return memoryQueue
  }
  const queue = createCloudflareQueue(jobs, binding.data)
  queues.set(env, queue)
  return queue
}

const consume = createQueueConsumer(jobs)

export const queueHandler: ExportedHandlerQueueHandler<CloudflareBindings> = async (batch, env) => {
  const queue = getQueue(env) as Queue<JobMap>
  await consume(batch, { enqueue: (job, payload) => queue.enqueue(job, payload) })
}
`

export const cloudflareQueueConfigSchema = () => `
    QUEUE_BINDING: z.preprocess(
      blankToUndefined,
      z.string().trim().min(1).default('${CLOUDFLARE_QUEUE_DEFAULT_BINDING}'),
    ),`

export const cloudflareQueueConfigMapping = () => `
    queueBinding: env.QUEUE_BINDING,`

export const cloudflareQueueHints = () => [
  `wrangler.jsonc: add "queues": { "producers": [{ "binding": "${CLOUDFLARE_QUEUE_DEFAULT_BINDING}", "queue": "${CLOUDFLARE_QUEUE_DEFAULT_NAME}" }], "consumers": [{ "queue": "${CLOUDFLARE_QUEUE_DEFAULT_NAME}", "max_retries": 3, "dead_letter_queue": "${CLOUDFLARE_QUEUE_DEFAULT_NAME}-dlq" }] }, create them with: wrangler queues create ${CLOUDFLARE_QUEUE_DEFAULT_NAME} and wrangler queues create ${CLOUDFLARE_QUEUE_DEFAULT_NAME}-dlq`,
  `the producer binding name is read from QUEUE_BINDING (default ${CLOUDFLARE_QUEUE_DEFAULT_BINDING}); set it under "vars" in wrangler.jsonc if you use another name`,
  'queue: every job shares one queue and the managed queue handler dispatches by job name. Failed jobs are retried with exponential backoff (2s up to 10 minutes) until Cloudflare max_retries (default 3) is spent, then go to dead_letter_queue, or are dropped when none is set. Delivery is at least once, so make jobs idempotent. Payloads must be JSON',
  'queue: without the binding, getQueue falls back to the in-process memory queue unless APP_ENV=production, so tests and a plain node run keep working',
]

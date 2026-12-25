import { z } from 'zod'
import type { JobMap, JobScope, Queue } from '../ports/queue.port'
import { assertJobPayload, dispatchJob, InvalidJobPayloadError } from '../queue/dispatch'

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

const envelopeSchema = z.object({
  job: z.string(),
  payload: z.unknown(),
})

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

  return async (batch: QueueBatch, scope: JobScope): Promise<void> => {
    for (const message of batch.messages) {
      const envelope = envelopeSchema.safeParse(message.body)
      if (!envelope.success) {
        logger.error('queue message dropped', { reason: 'invalid envelope', body: message.body })
        message.ack()
        continue
      }
      const { job, payload } = envelope.data
      const ctx = { ...scope, attempt: message.attempts }
      try {
        await dispatchJob(jobs, job, payload, ctx)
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

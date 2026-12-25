import type { JobContext, JobMap, Queue } from '../ports/queue.port'
import { assertJobPayload, dispatchJob } from '../queue/dispatch'

export type QueueLogger = {
  error(message: string, fields?: Record<string, unknown>): void
}

const consoleErrorLogger: QueueLogger = {
  error: (message, fields) => console.error(message, fields),
}

export const DEFAULT_MAX_ATTEMPTS = 3

export type MemoryQueueOptions = {
  env?: JobContext['env']
  logger?: QueueLogger
  maxAttempts?: number
  retryDelayMs?: number
  waitUntil?: (promise: Promise<unknown>) => void
}

export type MemoryQueue<J extends JobMap> = Queue<J> & { idle(): Promise<void> }

export function createMemoryQueue<J extends JobMap>(
  jobs: J,
  options: MemoryQueueOptions = {},
): MemoryQueue<J> {
  const {
    env = {},
    logger = consoleErrorLogger,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    retryDelayMs = 0,
    waitUntil,
  } = options
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError('maxAttempts must be a positive integer')
  }
  if (!Number.isFinite(retryDelayMs) || retryDelayMs < 0) {
    throw new RangeError('retryDelayMs must be zero or more')
  }
  const pending = new Set<Promise<void>>()

  const consume = async (job: string, payload: unknown) => {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await dispatchJob(jobs, job, payload, { env, attempt, enqueue })
        return
      } catch (error) {
        const exhausted = attempt === maxAttempts
        logger.error(exhausted ? 'job failed' : 'job attempt failed', {
          job,
          attempt,
          maxAttempts,
          error,
        })
        if (!exhausted && retryDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs))
        }
      }
    }
  }

  const enqueue = async (job: string, payload: unknown) => {
    assertJobPayload(jobs, job, payload)
    const message = structuredClone(payload)
    const task = Promise.resolve().then(() => consume(job, message))
    pending.add(task)
    void task.then(() => pending.delete(task))
    waitUntil?.(task)
  }

  return {
    enqueue,
    async idle() {
      while (pending.size > 0) await Promise.all([...pending])
    },
  }
}

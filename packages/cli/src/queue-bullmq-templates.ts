import { REDIS_DEFAULT_URL } from './cache-redis-templates.js'
import type { Manifest } from './manifest.js'
import { QUEUE_CLIENT_PATH, queueFiles } from './queue-templates.js'

export const BULLMQ_QUEUE_ADAPTER_PATH = 'src/shared/adapters/bullmq-queue.adapter.ts'
export const BULLMQ_QUEUE_TEST_PATH = 'src/shared/adapters/bullmq-queue.adapter.test.ts'
export const BULLMQ_WORKER_RUNNER_PATH = 'src/shared/queue/worker.ts'
export const BULLMQ_WORKER_ENTRY_PATH = 'src/worker.ts'

export const bullmqQueueAdapter =
  () => `import type { JobContext, JobMap, Queue } from '../ports/queue.port'
import { assertJobPayload, dispatchJob } from '../queue/dispatch'

export const QUEUE_NAME = 'kivo'
export const DEFAULT_MAX_ATTEMPTS = 3
export const DEFAULT_BACKOFF_MS = 1000

export const defaultJobOptions = {
  attempts: DEFAULT_MAX_ATTEMPTS,
  backoff: { type: 'exponential', delay: DEFAULT_BACKOFF_MS },
  removeOnComplete: { count: 100 },
  removeOnFail: { count: 1000 },
} as const

export type QueueLogger = {
  error(message: string, fields?: Record<string, unknown>): void
}

export const consoleErrorLogger: QueueLogger = {
  error: (message, fields) => console.error(message, fields),
}

export type JobProducer = {
  add(name: string, data: unknown): Promise<unknown>
}

export type ConsumedJob = {
  name: string
  data: unknown
}

export type FailedJob = {
  name: string
  attemptsMade: number
  opts: { attempts?: number }
}

export function createBullmqQueue<J extends JobMap>(
  jobs: J,
  producer: JobProducer,
): Queue<J> & JobContext {
  const enqueue = async (job: string, payload: unknown) => {
    assertJobPayload(jobs, job, payload)
    await producer.add(job, payload)
  }
  return { enqueue }
}

export function createJobProcessor(jobs: JobMap, ctx: JobContext) {
  return (job: ConsumedJob) => dispatchJob(jobs, job.name, job.data, ctx)
}

export function logJobFailure(logger: QueueLogger, job: FailedJob | undefined, error: Error) {
  if (!job) {
    logger.error('job failed', { error })
    return
  }
  const maxAttempts = job.opts.attempts ?? 1
  logger.error(job.attemptsMade >= maxAttempts ? 'job failed' : 'job attempt failed', {
    job: job.name,
    attempt: job.attemptsMade,
    maxAttempts,
    error,
  })
}
`

export const bullmqQueueTestFile = () => `import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createBullmqQueue, createJobProcessor, logJobFailure } from './bullmq-queue.adapter'

const schema = z.object({ id: z.string() })

describe('bullmq queue adapter', () => {
  it('validates the payload before producing', async () => {
    const producer = { add: vi.fn() }
    const queue = createBullmqQueue({ greet: { schema, handler: vi.fn() } }, producer)

    await queue.enqueue('greet', { id: 'u1' })
    await expect(queue.enqueue('greet', { id: 1 } as never)).rejects.toThrow()

    expect(producer.add).toHaveBeenCalledExactlyOnceWith('greet', { id: 'u1' })
  })

  it('processes a job with the parsed payload', async () => {
    const handler = vi.fn()
    const ctx = { enqueue: vi.fn() }
    const process = createJobProcessor({ greet: { schema, handler } }, ctx)

    await process({ name: 'greet', data: { id: 'u1' } })
    await expect(process({ name: 'greet', data: {} })).rejects.toThrow()

    expect(handler).toHaveBeenCalledExactlyOnceWith({ id: 'u1' }, ctx)
  })

  it('logs an attempt failure and the final failure', () => {
    const logger = { error: vi.fn() }
    const error = new Error('failure')

    logJobFailure(logger, { name: 'greet', attemptsMade: 1, opts: { attempts: 3 } }, error)
    logJobFailure(logger, { name: 'greet', attemptsMade: 3, opts: { attempts: 3 } }, error)

    expect(logger.error).toHaveBeenNthCalledWith(1, 'job attempt failed', expect.anything())
    expect(logger.error).toHaveBeenNthCalledWith(2, 'job failed', expect.anything())
  })
})
`

export const bullmqClientFile = () => `import { Queue } from 'bullmq'
import { getConfig } from '../../config'
import { jobs } from '../../jobs.generated'
import {
  consoleErrorLogger,
  createBullmqQueue,
  defaultJobOptions,
  QUEUE_NAME,
} from '../adapters/bullmq-queue.adapter'
import type { Queue as JobQueue } from '../ports/queue.port'

export const connectionFor = (env: NodeJS.ProcessEnv) => ({
  url: getConfig(env).redisUrl ?? '${REDIS_DEFAULT_URL}',
})

export function createProducer(env: NodeJS.ProcessEnv) {
  const producer = new Queue(QUEUE_NAME, {
    connection: { ...connectionFor(env), enableOfflineQueue: false },
    defaultJobOptions,
  })
  producer.on('error', (error) => consoleErrorLogger.error('queue error', { error }))
  return producer
}

const queues = new WeakMap<object, JobQueue<typeof jobs>>()

export function getQueue(env: NodeJS.ProcessEnv = process.env): JobQueue<typeof jobs> {
  const cached = queues.get(env)
  if (cached) return cached
  const queue = createBullmqQueue(jobs, createProducer(env))
  queues.set(env, queue)
  return queue
}
`

export const bullmqWorkerRunnerFile = () => `import { Worker } from 'bullmq'
import { jobs } from '../../jobs.generated'
import {
  consoleErrorLogger,
  createBullmqQueue,
  createJobProcessor,
  logJobFailure,
  QUEUE_NAME,
  type QueueLogger,
} from '../adapters/bullmq-queue.adapter'
import { connectionFor, createProducer } from './client'

export type WorkerOptions = {
  logger?: QueueLogger
  concurrency?: number
}

export function startWorker(env: NodeJS.ProcessEnv = process.env, options: WorkerOptions = {}) {
  const { logger = consoleErrorLogger, concurrency = 1 } = options
  const producer = createProducer(env)
  const processor = createJobProcessor(jobs, createBullmqQueue(jobs, producer))
  const worker = new Worker(QUEUE_NAME, processor, { connection: connectionFor(env), concurrency })
  worker.on('failed', (job, error) => logJobFailure(logger, job, error))
  worker.on('error', (error) => logger.error('worker error', { error }))
  return {
    async close() {
      await worker.close()
      await producer.close()
    },
  }
}
`

export const bullmqWorkerEntryFile = () => `import { startWorker } from './shared/queue/worker'

const worker = startWorker()
let closing = false

const SHUTDOWN_TIMEOUT_MS = 10_000

const shutdown = (signal: NodeJS.Signals) => {
  if (closing) {
    console.error(\`\${signal} received again, forcing exit\`)
    process.exit(1)
  }
  closing = true
  setTimeout(() => {
    console.error('shutdown timed out, forcing exit')
    process.exit(1)
  }, SHUTDOWN_TIMEOUT_MS).unref()
  console.log(\`\${signal} received, closing worker\`)
  worker.close().then(
    () => process.exit(0),
    (error) => {
      console.error('worker shutdown failed:', error)
      process.exit(1)
    },
  )
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => shutdown(signal))
}

console.log('worker started')
`

export const bullmqQueueFiles = (manifest: Manifest): Record<string, string> => ({
  ...queueFiles(manifest),
  [BULLMQ_QUEUE_ADAPTER_PATH]: bullmqQueueAdapter(),
  [BULLMQ_QUEUE_TEST_PATH]: bullmqQueueTestFile(),
  [QUEUE_CLIENT_PATH]: bullmqClientFile(),
  [BULLMQ_WORKER_RUNNER_PATH]: bullmqWorkerRunnerFile(),
  [BULLMQ_WORKER_ENTRY_PATH]: bullmqWorkerEntryFile(),
})

export const bullmqProviderHints = () => [
  `REDIS_URL: connection url (default ${REDIS_DEFAULT_URL} outside production), required with APP_ENV=production. Redis must run with maxmemory-policy noeviction (docker run -p 6379:6379 redis:7 redis-server --maxmemory-policy noeviction)`,
  'package.json scripts: add "worker": "tsx watch src/worker.ts", "build:worker": "esbuild src/worker.ts --bundle --platform=node --format=esm --packages=external --outfile=dist/worker.js" and "start:worker": "node dist/worker.js". Run the worker as its own process next to the app. Jobs enqueued while it is down wait in Redis',
  'queue: bullmq retries a failing job up to 3 attempts with exponential backoff from 1s (defaultJobOptions in bullmq-queue.adapter.ts), logging every failure. A job that exhausts its attempts stays in the failed set (last 1000 kept). The worker closes gracefully on SIGTERM and SIGINT. A second signal or 10s without closing forces exit 1. With Redis unreachable the worker logs connection errors in a loop until it is back, and enqueue rejects right away',
]

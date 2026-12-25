import { REDIS_DEFAULT_URL } from './cache-redis-templates.js'
import type { Manifest } from './manifest.js'
import { QUEUE_CLIENT_PATH, queueFiles } from './queue-templates.js'
import { isTraced } from './telemetry-async-templates.js'

export const BULLMQ_QUEUE_ADAPTER_PATH = 'src/shared/adapters/bullmq-queue.adapter.ts'
export const BULLMQ_QUEUE_TEST_PATH = 'src/shared/adapters/bullmq-queue.adapter.test.ts'
export const BULLMQ_WORKER_RUNNER_PATH = 'src/shared/queue/worker.ts'
export const BULLMQ_QUEUE_TRACING_TEST_PATH = 'src/shared/adapters/bullmq-queue.tracing.test.ts'
export const BULLMQ_WORKER_ENTRY_PATH = 'src/worker.ts'

export const BULLMQ_DEFAULT_QUEUE_NAME = 'jobs'

export const bullmqConfigSchema = () => `
    QUEUE_NAME: z.preprocess(
      blankToUndefined,
      z
        .string()
        .regex(/^[^:]+$/, 'must not contain :')
        .optional(),
    ),`

export const bullmqConfigRefine = () => `
  .superRefine((env, ctx) => {
    if (env.APP_ENV === 'production' && !env.QUEUE_NAME)
      ctx.addIssue({ code: 'custom', path: ['QUEUE_NAME'], message: 'required in production' })
  })`

export const bullmqConfigMapping = () => `
    queueName: env.QUEUE_NAME ?? '${BULLMQ_DEFAULT_QUEUE_NAME}',`

export const bullmqQueueAdapter = (
  traced = false,
) => `import type { JobContext, JobMap, JobScope, Queue } from '../ports/queue.port'${traced ? "\nimport type { Telemetry } from '../ports/telemetry.port'" : ''}
import { assertJobPayload, dispatchJob } from '../queue/dispatch'${traced ? "\nimport { parseTraceMetadata, traceConsume, traceEnqueue } from '../telemetry/tracing'" : ''}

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

${
  traced
    ? `export type JobTelemetryOptions = { telemetry: { metadata: string } }

export type JobProducer = {
  add(name: string, data: unknown, opts?: JobTelemetryOptions): Promise<unknown>
}

export type ConsumedJob = {
  name: string
  data: unknown
  attemptsMade: number
  opts?: { telemetry?: { metadata?: string } }
}

export type TracingOptions = { telemetry?: Telemetry }`
    : `export type JobProducer = {
  add(name: string, data: unknown): Promise<unknown>
}

export type ConsumedJob = {
  name: string
  data: unknown
  attemptsMade: number
}`
}

export type FailedJob = {
  name: string
  attemptsMade: number
  opts: { attempts?: number }
}

${
  traced
    ? `export function createBullmqQueue<J extends JobMap>(
  jobs: J,
  producer: JobProducer,
  options: TracingOptions = {},
): Queue<J> & Pick<JobContext, 'enqueue'> {
  const enqueue = async (job: string, payload: unknown) => {
    assertJobPayload(jobs, job, payload)
    await traceEnqueue(options.telemetry, job, async (trace) => {
      if (trace) {
        await producer.add(job, payload, { telemetry: { metadata: JSON.stringify(trace) } })
      } else {
        await producer.add(job, payload)
      }
    })
  }
  return { enqueue }
}

export function createJobProcessor(jobs: JobMap, scope: JobScope, options: TracingOptions = {}) {
  return (job: ConsumedJob) =>
    traceConsume(
      options.telemetry,
      job.name,
      parseTraceMetadata(job.opts?.telemetry?.metadata),
      () => dispatchJob(jobs, job.name, job.data, { ...scope, attempt: job.attemptsMade + 1 }),
    )
}`
    : `export function createBullmqQueue<J extends JobMap>(
  jobs: J,
  producer: JobProducer,
): Queue<J> & Pick<JobContext, 'enqueue'> {
  const enqueue = async (job: string, payload: unknown) => {
    assertJobPayload(jobs, job, payload)
    await producer.add(job, payload)
  }
  return { enqueue }
}

export function createJobProcessor(jobs: JobMap, scope: JobScope) {
  return (job: ConsumedJob) =>
    dispatchJob(jobs, job.name, job.data, { ...scope, attempt: job.attemptsMade + 1 })
}`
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

  it('processes a job with the parsed payload, the env and the attempt number', async () => {
    const handler = vi.fn()
    const scope = { env: { APP_ENV: 'test' }, enqueue: vi.fn() }
    const process = createJobProcessor({ greet: { schema, handler } }, scope)

    await process({ name: 'greet', data: { id: 'u1' }, attemptsMade: 1 })
    await expect(process({ name: 'greet', data: {}, attemptsMade: 0 })).rejects.toThrow()

    expect(handler).toHaveBeenCalledExactlyOnceWith({ id: 'u1' }, { ...scope, attempt: 2 })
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

export const bullmqClientFile = (traced = false) => `import { Queue } from 'bullmq'
import { getConfig } from '../../config'
import { jobs } from '../../jobs.generated'
import {
  consoleErrorLogger,
  createBullmqQueue,
  defaultJobOptions,
} from '../adapters/bullmq-queue.adapter'
import type { Queue as JobQueue } from '../ports/queue.port'${traced ? "\nimport { getTelemetry } from '../telemetry/client'" : ''}

export const connectionFor = (env: NodeJS.ProcessEnv) => ({
  url: getConfig(env).redisUrl ?? '${REDIS_DEFAULT_URL}',
})

export function createProducer(env: NodeJS.ProcessEnv) {
  const producer = new Queue(getConfig(env).queueName, {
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
  const queue = createBullmqQueue(jobs, createProducer(env)${traced ? ', {\n    telemetry: getTelemetry(env),\n  }' : ''})
  queues.set(env, queue)
  return queue
}
`

export const bullmqWorkerRunnerFile = (traced = false) => `import { Worker } from 'bullmq'
import { getConfig } from '../../config'
import { jobs } from '../../jobs.generated'
import {
  consoleErrorLogger,
  createBullmqQueue,
  createJobProcessor,
  logJobFailure,
  type QueueLogger,
} from '../adapters/bullmq-queue.adapter'
${traced ? "import { getTelemetry } from '../telemetry/client'\n" : ''}import { connectionFor, createProducer } from './client'

export type WorkerOptions = {
  logger?: QueueLogger
  concurrency?: number
}

export function startWorker(env: NodeJS.ProcessEnv = process.env, options: WorkerOptions = {}) {
  const { logger = consoleErrorLogger, concurrency = 1 } = options
  const producer = createProducer(env)
${
  traced
    ? `  const telemetry = getTelemetry(env)
  const { enqueue } = createBullmqQueue(jobs, producer, { telemetry })
  const processor = createJobProcessor(jobs, { env, enqueue }, { telemetry })`
    : `  const { enqueue } = createBullmqQueue(jobs, producer)
  const processor = createJobProcessor(jobs, { env, enqueue })`
}
  const worker = new Worker(getConfig(env).queueName, processor, {
    connection: connectionFor(env),
    concurrency,
  })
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

export const bullmqWorkerEntryFile = (
  traced = false,
) => `import { startWorker } from './shared/queue/worker'${traced ? "\nimport { getTelemetry } from './shared/telemetry/client'" : ''}

const worker = startWorker()${traced ? '\nconst telemetry = getTelemetry()' : ''}
let closingAt: number | undefined

const SHUTDOWN_TIMEOUT_MS = 10_000
const REPEATED_SIGNAL_MS = 1_000

const shutdown = (signal: NodeJS.Signals) => {
  if (closingAt !== undefined) {
    // tsx and npm forward signals, so one stop request can arrive twice.
    if (performance.now() - closingAt < REPEATED_SIGNAL_MS) return
    console.error(\`\${signal} received again, forcing exit\`)
    process.exit(1)
  }
  closingAt = performance.now()
  setTimeout(() => {
    console.error('shutdown timed out, forcing exit')
    process.exit(1)
  }, SHUTDOWN_TIMEOUT_MS).unref()
  console.log(\`\${signal} received, closing worker\`)
${
  traced
    ? `  worker
    .close()
    .then(() => telemetry.shutdown())
    .then(
      () => process.exit(0),
      (error) => {
        console.error('worker shutdown failed:', error)
        process.exit(1)
      },
    )`
    : `  worker.close().then(
    () => process.exit(0),
    (error) => {
      console.error('worker shutdown failed:', error)
      process.exit(1)
    },
  )`
}
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => shutdown(signal))
}

console.log('worker started')
`

export const bullmqQueueTracingTestFile =
  () => `import { ROOT_CONTEXT, trace } from '@opentelemetry/api'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createRecordingTelemetry, parentSpanId } from '../telemetry/memory-exporter'
import { runInContext } from '../telemetry/tracing'
import { createBullmqQueue, createJobProcessor } from './bullmq-queue.adapter'

const schema = z.object({ id: z.string() })

describe('bullmq queue tracing', () => {
  it('carries the trace in the job options and continues it when processed', async () => {
    const { telemetry, named } = createRecordingTelemetry()
    const handler = vi.fn()
    const jobs = { greet: { schema, handler } }
    const added: { name: string; data: unknown; opts?: { telemetry: { metadata: string } } }[] = []
    const queue = createBullmqQueue(
      jobs,
      { add: async (name, data, opts) => void added.push({ name, data, opts }) },
      { telemetry },
    )
    const scope = { env: {}, enqueue: vi.fn() }
    const process = createJobProcessor(jobs, scope, { telemetry })
    const request = telemetry.tracer.startSpan('request')

    await runInContext(trace.setSpan(ROOT_CONTEXT, request), () =>
      queue.enqueue('greet', { id: 'u1' }),
    )
    await process({ ...(added[0] as (typeof added)[number]), attemptsMade: 0 })
    request.end()
    await telemetry.flush()

    expect(added[0]?.data).toEqual({ id: 'u1' })
    expect(handler).toHaveBeenCalledExactlyOnceWith({ id: 'u1' }, { ...scope, attempt: 1 })
    expect(parentSpanId(named('consume greet'))).toBe(named('enqueue greet')?.spanContext().spanId)
    expect(named('consume greet')?.spanContext().traceId).toBe(
      named('request')?.spanContext().traceId,
    )
  })

  it('adds no job options when telemetry is off', async () => {
    const producer = { add: vi.fn() }
    const queue = createBullmqQueue({ greet: { schema, handler: vi.fn() } }, producer)

    await queue.enqueue('greet', { id: 'u1' })

    expect(producer.add).toHaveBeenCalledExactlyOnceWith('greet', { id: 'u1' })
  })

  it('processes jobs with missing or unusable trace options', async () => {
    const { telemetry, named } = createRecordingTelemetry()
    const handler = vi.fn()
    const process = createJobProcessor(
      { greet: { schema, handler } },
      { env: {}, enqueue: vi.fn() },
      { telemetry },
    )

    await process({ name: 'greet', data: { id: 'u1' }, attemptsMade: 0 })
    await process({
      name: 'greet',
      data: { id: 'u2' },
      attemptsMade: 0,
      opts: { telemetry: { metadata: 'nope' } },
    })
    await telemetry.flush()

    expect(handler).toHaveBeenCalledTimes(2)
    expect(parentSpanId(named('consume greet'))).toBeUndefined()
  })
})
`

export const bullmqQueueFiles = (manifest: Manifest): Record<string, string> => {
  const traced = isTraced(manifest)
  return {
    ...queueFiles(manifest),
    [BULLMQ_QUEUE_ADAPTER_PATH]: bullmqQueueAdapter(traced),
    [BULLMQ_QUEUE_TEST_PATH]: bullmqQueueTestFile(),
    [QUEUE_CLIENT_PATH]: bullmqClientFile(traced),
    [BULLMQ_WORKER_RUNNER_PATH]: bullmqWorkerRunnerFile(traced),
    [BULLMQ_WORKER_ENTRY_PATH]: bullmqWorkerEntryFile(traced),
    ...(traced ? { [BULLMQ_QUEUE_TRACING_TEST_PATH]: bullmqQueueTracingTestFile() } : {}),
  }
}

export const bullmqProviderHints = () => [
  `REDIS_URL: connection url (default ${REDIS_DEFAULT_URL} outside production), required with APP_ENV=production. Redis must run with maxmemory-policy noeviction (docker run -p 6379:6379 redis:7 redis-server --maxmemory-policy noeviction)`,
  `QUEUE_NAME: the BullMQ queue, default ${BULLMQ_DEFAULT_QUEUE_NAME} outside production, required with APP_ENV=production. Apps that share a Redis need different names, or each worker takes the other app's jobs`,
  'package.json scripts: add "worker": "tsx watch src/worker.ts", "build:worker": "esbuild src/worker.ts --bundle --platform=node --format=esm --packages=external --outfile=dist/worker.js" and "start:worker": "node dist/worker.js". Run the worker as its own process next to the app. Jobs enqueued while it is down wait in Redis',
  'queue: bullmq retries a failing job up to 3 attempts with exponential backoff from 1s (defaultJobOptions in bullmq-queue.adapter.ts), logging every failure. A job that exhausts its attempts stays in the failed set (last 1000 kept). The worker closes gracefully on SIGTERM and SIGINT. A second signal or 10s without closing forces exit 1. With Redis unreachable the worker logs connection errors in a loop until it is back, and enqueue rejects right away',
]

export const bullmqTelemetryHints = () => [
  'queue: with telemetry the trace context travels in the job option telemetry.metadata. Do not set the BullMQ Queue telemetry option (for example bullmq-otel) in createProducer, it overwrites that metadata and breaks the link between enqueue and consume',
]

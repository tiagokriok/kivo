import { byBiomeOrder } from './events-templates.js'
import type { Manifest } from './manifest.js'
import { eventKey as jobKey, toPascalCase } from './render.js'
import { isTraced } from './telemetry-async-templates.js'

export const QUEUE_PORT_PATH = 'src/shared/ports/queue.port.ts'
export const MEMORY_QUEUE_ADAPTER_PATH = 'src/shared/adapters/memory-queue.adapter.ts'
export const MEMORY_QUEUE_TEST_PATH = 'src/shared/adapters/memory-queue.adapter.test.ts'
export const QUEUE_DISPATCH_PATH = 'src/shared/queue/dispatch.ts'
export const MEMORY_QUEUE_TRACING_TEST_PATH = 'src/shared/adapters/memory-queue.tracing.test.ts'
export const QUEUE_CLIENT_PATH = 'src/shared/queue/client.ts'
export const JOBS_REGISTRY_PATH = 'src/jobs.generated.ts'

export const jobFilePath = (job: string) => `src/jobs/${job}.job.ts`
export const jobTestFilePath = (job: string) => `src/jobs/${job}.job.test.ts`

const camelCase = (job: string) => {
  const pascal = toPascalCase(job)
  return pascal.charAt(0).toLowerCase() + pascal.slice(1)
}

export const jobNames = (job: string) => {
  const pascal = toPascalCase(job)
  const camel = camelCase(job)
  return { schema: `${camel}Schema`, job: `${camel}Job`, payload: `${pascal}Payload` }
}

export const queuePort = () => `import type { z } from 'zod'

export type JobContext = {
  enqueue(job: string, payload: unknown): Promise<void>
}

export type JobDefinition<S extends z.ZodType = z.ZodType> = {
  schema: S
  handler(payload: z.output<S>, ctx: JobContext): void | Promise<void>
}

export type JobMap = Record<string, JobDefinition>

export type Queue<J extends JobMap> = {
  enqueue<K extends keyof J & string>(job: K, payload: z.input<J[K]['schema']>): Promise<void>
}
`

export const queueDispatchFile =
  () => `import type { JobContext, JobMap } from '../ports/queue.port'

// Tells a payload that can never succeed from an error thrown inside the handler.
export class InvalidJobPayloadError extends Error {
  constructor(job: string, cause: unknown) {
    super(\`invalid payload for job "\${job}"\`, { cause })
    this.name = 'InvalidJobPayloadError'
  }
}

const lookup = (jobs: JobMap, job: string) => {
  const definition = Object.hasOwn(jobs, job) ? jobs[job] : undefined
  if (!definition) throw new Error(\`unknown job "\${job}"\`)
  return definition
}

export function assertJobPayload(jobs: JobMap, job: string, payload: unknown): void {
  lookup(jobs, job).schema.parse(payload)
}

export async function dispatchJob(
  jobs: JobMap,
  job: string,
  payload: unknown,
  ctx: JobContext,
): Promise<void> {
  const definition = lookup(jobs, job)
  const parsed = definition.schema.safeParse(payload)
  if (!parsed.success) throw new InvalidJobPayloadError(job, parsed.error)
  await definition.handler(parsed.data, ctx)
}
`

export const memoryQueueAdapter = (
  traced = false,
) => `import type { JobMap, Queue } from '../ports/queue.port'${traced ? "\nimport type { Telemetry } from '../ports/telemetry.port'" : ''}
import { assertJobPayload, dispatchJob } from '../queue/dispatch'${traced ? "\nimport { type TraceCarrier, traceConsume, traceEnqueue } from '../telemetry/tracing'" : ''}

export type QueueLogger = {
  error(message: string, fields?: Record<string, unknown>): void
}

const consoleErrorLogger: QueueLogger = {
  error: (message, fields) => console.error(message, fields),
}

export const DEFAULT_MAX_ATTEMPTS = 3

export type MemoryQueueOptions = {
  logger?: QueueLogger
  maxAttempts?: number
  retryDelayMs?: number
  waitUntil?: (promise: Promise<unknown>) => void${traced ? '\n  telemetry?: Telemetry | (() => Telemetry | undefined)' : ''}
}

export type MemoryQueue<J extends JobMap> = Queue<J> & { idle(): Promise<void> }

export function createMemoryQueue<J extends JobMap>(
  jobs: J,
  options: MemoryQueueOptions = {},
): MemoryQueue<J> {
  const {
    logger = consoleErrorLogger,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    retryDelayMs = 0,
    waitUntil,${traced ? '\n    telemetry,' : ''}
  } = options
${traced ? "  const resolveTelemetry = () => (typeof telemetry === 'function' ? telemetry() : telemetry)\n" : ''}  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError('maxAttempts must be a positive integer')
  }
  if (!Number.isFinite(retryDelayMs) || retryDelayMs < 0) {
    throw new RangeError('retryDelayMs must be zero or more')
  }
  const pending = new Set<Promise<void>>()

  const consume = async (job: string, payload: unknown${traced ? ', trace?: TraceCarrier' : ''}) => {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        ${traced ? 'await traceConsume(resolveTelemetry(), job, trace, () =>\n          dispatchJob(jobs, job, payload, ctx),\n        )' : 'await dispatchJob(jobs, job, payload, ctx)'}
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
${
  traced
    ? `    await traceEnqueue(resolveTelemetry(), job, async (trace) => {
      const task = Promise.resolve().then(() => consume(job, message, trace))
      pending.add(task)
      void task.then(() => pending.delete(task))
      waitUntil?.(task)
    })`
    : `    const task = Promise.resolve().then(() => consume(job, message))
    pending.add(task)
    void task.then(() => pending.delete(task))
    waitUntil?.(task)`
}
  }
  const ctx = { enqueue }

  return {
    enqueue,
    async idle() {
      while (pending.size > 0) await Promise.all([...pending])
    },
  }
}
`

export const memoryQueueTestFile = () => `import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createMemoryQueue } from './memory-queue.adapter'

const schema = z.object({ id: z.string() })

describe('memory queue', () => {
  it('runs the handler with the parsed payload', async () => {
    const handler = vi.fn()
    const queue = createMemoryQueue({ greet: { schema, handler } })

    await queue.enqueue('greet', { id: 'u1' })
    await queue.idle()

    expect(handler).toHaveBeenCalledExactlyOnceWith({ id: 'u1' }, expect.anything())
  })

  it('rejects an invalid payload at enqueue without running the handler', async () => {
    const handler = vi.fn()
    const queue = createMemoryQueue({ greet: { schema, handler } })

    await expect(queue.enqueue('greet', { id: 1 } as never)).rejects.toThrow()
    await queue.idle()

    expect(handler).not.toHaveBeenCalled()
  })

  it('retries a failing handler and logs each failure', async () => {
    const logger = { error: vi.fn() }
    const handler = vi
      .fn()
      .mockRejectedValueOnce(new Error('failure'))
      .mockResolvedValueOnce(undefined)
    const queue = createMemoryQueue({ greet: { schema, handler } }, { logger })

    await queue.enqueue('greet', { id: 'u1' })
    await queue.idle()

    expect(handler).toHaveBeenCalledTimes(2)
    expect(logger.error).toHaveBeenCalledOnce()
  })

  it('hands the handler a ctx that enqueues other jobs', async () => {
    const child = vi.fn()
    const queue = createMemoryQueue({
      parent: { schema, handler: (payload, ctx) => ctx.enqueue('child', payload) },
      child: { schema, handler: child },
    })

    await queue.enqueue('parent', { id: 'u1' })
    await queue.idle()

    expect(child).toHaveBeenCalledExactlyOnceWith({ id: 'u1' }, expect.anything())
  })

  it('gives up after maxAttempts and keeps the queue working', async () => {
    const logger = { error: vi.fn() }
    const failing = vi.fn().mockRejectedValue(new Error('failure'))
    const healthy = vi.fn()
    const queue = createMemoryQueue(
      { failing: { schema, handler: failing }, healthy: { schema, handler: healthy } },
      { logger, maxAttempts: 2 },
    )

    await queue.enqueue('failing', { id: 'u1' })
    await queue.enqueue('healthy', { id: 'u1' })
    await queue.idle()

    expect(failing).toHaveBeenCalledTimes(2)
    expect(healthy).toHaveBeenCalledOnce()
    expect(logger.error).toHaveBeenCalledTimes(2)
  })
})
`

export const queueClientFile = (manifest?: Manifest) => {
  const traced = manifest ? isTraced(manifest) : false
  if (!traced) {
    return `import { jobs } from '../../jobs.generated'
import { createMemoryQueue } from '../adapters/memory-queue.adapter'
import type { Queue } from '../ports/queue.port'

let queue: Queue<typeof jobs> | undefined

export function getQueue(_env: object = {}): Queue<typeof jobs> {
  queue ??= createMemoryQueue(jobs)
  return queue
}
`
  }
  const node = manifest?.runtime === 'node'
  return node
    ? `import { jobs } from '../../jobs.generated'
import { createMemoryQueue } from '../adapters/memory-queue.adapter'
import type { Queue } from '../ports/queue.port'
import { getTelemetry } from '../telemetry/client'

let queue: Queue<typeof jobs> | undefined

export function getQueue(_env: object = {}): Queue<typeof jobs> {
  queue ??= createMemoryQueue(jobs, { telemetry: () => getTelemetry() })
  return queue
}
`
    : `import { jobs } from '../../jobs.generated'
import { createMemoryQueue } from '../adapters/memory-queue.adapter'
import type { Queue } from '../ports/queue.port'
import { getTelemetry } from '../telemetry/client'

let queue: Queue<typeof jobs> | undefined
let latestEnv: object = {}

export function getQueue(env?: object): Queue<typeof jobs> {
  if (env) latestEnv = env
  queue ??= createMemoryQueue(jobs, { telemetry: () => getTelemetry(latestEnv) })
  return queue
}
`
}

export const memoryQueueTracingTestFile =
  () => `import { ROOT_CONTEXT, trace } from '@opentelemetry/api'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createRecordingTelemetry, parentSpanId } from '../telemetry/memory-exporter'
import { runInContext } from '../telemetry/tracing'
import { createMemoryQueue } from './memory-queue.adapter'

const schema = z.object({ id: z.string() })

describe('memory queue tracing', () => {
  it('continues the enqueuing trace in the consume span', async () => {
    const { telemetry, named } = createRecordingTelemetry()
    const queue = createMemoryQueue({ greet: { schema, handler: () => {} } }, { telemetry })
    const request = telemetry.tracer.startSpan('request')

    await runInContext(trace.setSpan(ROOT_CONTEXT, request), () =>
      queue.enqueue('greet', { id: 'u1' }),
    )
    await queue.idle()
    request.end()
    await telemetry.flush()

    expect(parentSpanId(named('consume greet'))).toBe(named('enqueue greet')?.spanContext().spanId)
    expect(parentSpanId(named('enqueue greet'))).toBe(named('request')?.spanContext().spanId)
    expect(named('consume greet')?.spanContext().traceId).toBe(
      named('request')?.spanContext().traceId,
    )
  })

  it('links a job enqueued by a handler to the job that enqueued it', async () => {
    const { telemetry, named } = createRecordingTelemetry()
    const queue = createMemoryQueue(
      {
        parent: { schema, handler: (payload, ctx) => ctx.enqueue('child', payload) },
        child: { schema, handler: () => {} },
      },
      { telemetry },
    )

    await queue.enqueue('parent', { id: 'u1' })
    await queue.idle()
    await telemetry.flush()

    expect(parentSpanId(named('enqueue child'))).toBe(named('consume parent')?.spanContext().spanId)
    expect(named('consume child')?.spanContext().traceId).toBe(
      named('consume parent')?.spanContext().traceId,
    )
  })

  it('records one failing consume span per attempt', async () => {
    const { telemetry, spans } = createRecordingTelemetry()
    const queue = createMemoryQueue(
      {
        flaky: {
          schema,
          handler: () => {
            throw new Error('failure')
          },
        },
      },
      { telemetry, maxAttempts: 2, logger: { error: () => {} } },
    )

    await queue.enqueue('flaky', { id: 'u1' })
    await queue.idle()
    await telemetry.flush()

    const attempts = spans.filter((span) => span.name === 'consume flaky')
    expect(attempts).toHaveLength(2)
    for (const span of attempts) expect(span.status.code).toBe(2)
  })

  it('resolves telemetry lazily so a later telemetry still traces', async () => {
    const { telemetry, named } = createRecordingTelemetry()
    let current: typeof telemetry | undefined
    const queue = createMemoryQueue(
      { greet: { schema, handler: () => {} } },
      { telemetry: () => current },
    )

    await queue.enqueue('greet', { id: 'u1' })
    await queue.idle()
    current = telemetry
    await queue.enqueue('greet', { id: 'u2' })
    await queue.idle()
    await telemetry.flush()

    expect(named('enqueue greet')).toBeDefined()
    expect(named('consume greet')).toBeDefined()
  })

  it('does not enqueue a span for a payload that fails validation', async () => {
    const { telemetry, spans } = createRecordingTelemetry()
    const queue = createMemoryQueue({ greet: { schema, handler: () => {} } }, { telemetry })

    await expect(queue.enqueue('greet', { id: 1 } as never)).rejects.toThrow()
    await telemetry.flush()

    expect(spans).toHaveLength(0)
  })
})
`

export const jobFile = (job: string) => {
  const { schema, job: definition, payload } = jobNames(job)
  const handlerLine = `  async handler(_payload: ${payload}, _ctx: JobContext): Promise<void> {},`
  const handler =
    handlerLine.length <= 100
      ? handlerLine
      : `  async handler(\n    _payload: ${payload},\n    _ctx: JobContext,\n  ): Promise<void> {},`
  return `import { z } from 'zod'
import type { JobContext, JobDefinition } from '../shared/ports/queue.port'

export const ${schema} = z.object({
  id: z.string(),
})

export type ${payload} = z.infer<typeof ${schema}>

export const ${definition} = {
  schema: ${schema},
${handler}
} satisfies JobDefinition<typeof ${schema}>
`
}

export const jobTestFile = (job: string) => {
  const { job: definition } = jobNames(job)
  const rejectsLine = `    await expect(createMemoryQueue(jobs).enqueue('${job}', {} as never)).rejects.toThrow()`
  const rejectsInvalid =
    rejectsLine.length <= 100
      ? rejectsLine
      : `    await expect(\n      createMemoryQueue(jobs).enqueue('${job}', {} as never),\n    ).rejects.toThrow()`
  return `import { afterEach, describe, expect, it, vi } from 'vitest'
import { jobs } from '../jobs.generated'
import { createMemoryQueue } from '../shared/adapters/memory-queue.adapter'
import { dispatchJob } from '../shared/queue/dispatch'
import { ${definition} } from './${job}.job'

describe('${job} job', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('runs end to end through the shared queue', async () => {
    const handler = vi.spyOn(${definition}, 'handler')

    await createMemoryQueue(jobs).enqueue('${job}', { id: 'job_1' })

    await vi.waitFor(() =>
      expect(handler).toHaveBeenCalledExactlyOnceWith({ id: 'job_1' }, expect.anything()),
    )
  })

  it('rejects an invalid payload at enqueue', async () => {
    const handler = vi.spyOn(${definition}, 'handler')

${rejectsInvalid}

    expect(handler).not.toHaveBeenCalled()
  })

  it('rejects an invalid payload at consume', async () => {
    const handler = vi.spyOn(${definition}, 'handler')

    const consumed = dispatchJob(jobs, '${job}', {}, { enqueue: vi.fn() })

    await expect(consumed).rejects.toThrow()

    expect(handler).not.toHaveBeenCalled()
  })

  it('lets a handler enqueue another job through ctx', async () => {
    const child = vi.fn()
    const queue = createMemoryQueue({
      parent: {
        schema: ${definition}.schema,
        handler: (payload, ctx) => ctx.enqueue('child', payload),
      },
      child: {
        schema: ${definition}.schema,
        handler: child,
      },
    })

    await queue.enqueue('parent', { id: 'job_1' })
    await queue.idle()

    expect(child).toHaveBeenCalledExactlyOnceWith({ id: 'job_1' }, expect.anything())
  })

  it('logs a failing consumer and retries up to maxAttempts', async () => {
    const logger = { error: vi.fn() }
    const handler = vi.fn().mockRejectedValue(new Error('failure'))
    const queue = createMemoryQueue(
      {
        ${jobKey(job)}: {
          schema: ${definition}.schema,
          handler,
        },
      },
      { logger, maxAttempts: 2 },
    )

    await queue.enqueue('${job}', { id: 'job_1' })
    await queue.idle()

    expect(handler).toHaveBeenCalledTimes(2)
    expect(logger.error).toHaveBeenCalledTimes(2)
  })
})
`
}

export const jobsRegistryFile = (jobs: Manifest['jobs']) => {
  const names = [...new Set(jobs.map((job) => job.name))].sort(byBiomeOrder)
  if (names.length === 0) return 'export const jobs = {}\n'
  const imports = names.map((name) => `import { ${jobNames(name).job} } from './jobs/${name}.job'`)
  const entries = names.map((name) => `  ${jobKey(name)}: ${jobNames(name).job},\n`)
  return `${imports.join('\n')}

export const jobs = {
${entries.join('')}}
`
}

export const queueFiles = (manifest: Manifest): Record<string, string> => ({
  [QUEUE_PORT_PATH]: queuePort(),
  [MEMORY_QUEUE_ADAPTER_PATH]: memoryQueueAdapter(isTraced(manifest)),
  [MEMORY_QUEUE_TEST_PATH]: memoryQueueTestFile(),
  [QUEUE_DISPATCH_PATH]: queueDispatchFile(),
  [QUEUE_CLIENT_PATH]: queueClientFile(manifest),
  [JOBS_REGISTRY_PATH]: jobsRegistryFile(manifest.jobs),
  ...(isTraced(manifest) ? { [MEMORY_QUEUE_TRACING_TEST_PATH]: memoryQueueTracingTestFile() } : {}),
})

export const jobFiles = (job: string): Record<string, string> => ({
  [jobFilePath(job)]: jobFile(job),
  [jobTestFilePath(job)]: jobTestFile(job),
})

export const queueProviderHints = () => [
  'queue: the memory provider runs jobs in-process. Jobs are lost on restart or isolate recycle and retried up to 3 times with no delay. On Workers they run fire-and-forget after the response and may be cut off when the isolate ends. Use it for development and tests',
]

import { byBiomeOrder, eventKey as jobKey } from './events-templates.js'
import type { Manifest } from './manifest.js'
import { toPascalCase } from './render.js'

export const QUEUE_PORT_PATH = 'src/shared/ports/queue.port.ts'
export const MEMORY_QUEUE_ADAPTER_PATH = 'src/shared/adapters/memory-queue.adapter.ts'
export const MEMORY_QUEUE_TEST_PATH = 'src/shared/adapters/memory-queue.adapter.test.ts'
export const QUEUE_DISPATCH_PATH = 'src/shared/queue/dispatch.ts'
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
  await definition.handler(definition.schema.parse(payload), ctx)
}
`

export const memoryQueueAdapter = () => `import type { JobMap, Queue } from '../ports/queue.port'
import { assertJobPayload, dispatchJob } from '../queue/dispatch'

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
  waitUntil?: (promise: Promise<unknown>) => void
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
        await dispatchJob(jobs, job, payload, ctx)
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

export const queueClientFile = () => `import { jobs } from '../../jobs.generated'
import { createMemoryQueue } from '../adapters/memory-queue.adapter'
import type { Queue } from '../ports/queue.port'

let queue: Queue<typeof jobs> | undefined

export function getQueue(_env: object = {}): Queue<typeof jobs> {
  queue ??= createMemoryQueue(jobs)
  return queue
}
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
  [MEMORY_QUEUE_ADAPTER_PATH]: memoryQueueAdapter(),
  [MEMORY_QUEUE_TEST_PATH]: memoryQueueTestFile(),
  [QUEUE_DISPATCH_PATH]: queueDispatchFile(),
  [QUEUE_CLIENT_PATH]: queueClientFile(),
  [JOBS_REGISTRY_PATH]: jobsRegistryFile(manifest.jobs),
})

export const jobFiles = (job: string): Record<string, string> => ({
  [jobFilePath(job)]: jobFile(job),
  [jobTestFilePath(job)]: jobTestFile(job),
})

export const queueProviderHints = () => [
  'queue: the memory provider runs jobs in-process. Jobs are lost on restart or isolate recycle and retried up to 3 times with no delay. On Workers they run fire-and-forget after the response and may be cut off when the isolate ends. Use it for development and tests',
]

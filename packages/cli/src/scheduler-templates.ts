import type { Manifest } from './manifest.js'
import { toPascalCase } from './render.js'

export const SCHEDULER_PORT_PATH = 'src/shared/ports/scheduler.port.ts'
export const NATIVE_SCHEDULER_ADAPTER_PATH = 'src/shared/adapters/native-scheduler.adapter.ts'
export const NATIVE_SCHEDULER_TEST_PATH = 'src/shared/adapters/native-scheduler.adapter.test.ts'
export const SCHEDULER_CLIENT_PATH = 'src/shared/scheduler/client.ts'
export const SCHEDULES_REGISTRY_PATH = 'src/schedules.generated.ts'

export const scheduleFilePath = (name: string) => `src/schedules/${name}.schedule.ts`
export const scheduleTestFilePath = (name: string) => `src/schedules/${name}.schedule.test.ts`

export const scheduleNames = (name: string) => ({ run: `run${toPascalCase(name)}` })

export const schedulerPort = () => `export type ScheduledTask = {
  name: string
  cron: string
  run: (env: object) => void | Promise<void>
}

export type Scheduler = {
  dispatch(cron: string, env: object): Promise<void>
}
`

export const nativeSchedulerAdapter =
  () => `import type { ScheduledTask, Scheduler } from '../ports/scheduler.port'

export type SchedulerErrorLogger = {
  error(message: string, fields?: Record<string, unknown>): void
}

const consoleErrorLogger: SchedulerErrorLogger = {
  error: (message, fields) => console.error(message, fields),
}

export function createNativeScheduler(
  tasks: ScheduledTask[],
  options: { logger?: SchedulerErrorLogger } = {},
): Scheduler {
  const { logger = consoleErrorLogger } = options

  return {
    async dispatch(cron, env) {
      const due = tasks.filter((task) => task.cron === cron)
      const results = await Promise.allSettled(due.map(async (task) => task.run(env)))
      const errors = results.flatMap((result, index) => {
        if (result.status === 'fulfilled') return []
        logger.error('scheduled task failed', { task: due[index]?.name, error: result.reason })
        return [result.reason]
      })
      if (errors.length > 0) {
        throw new AggregateError(errors, \`\${errors.length} scheduled task(s) failed\`)
      }
    },
  }
}
`

export const nativeSchedulerTestFile = () => `import { Cron } from 'croner'
import { describe, expect, it, vi } from 'vitest'
import { schedules } from '../../schedules.generated'
import { createNativeScheduler } from './native-scheduler.adapter'

describe('native scheduler', () => {
  it('runs only the tasks registered for the cron', async () => {
    const hourly = vi.fn()
    const daily = vi.fn()
    const scheduler = createNativeScheduler([
      { name: 'hourly', cron: '0 * * * *', run: hourly },
      { name: 'daily', cron: '0 0 * * *', run: daily },
    ])

    await scheduler.dispatch('0 * * * *', { bound: true })

    expect(hourly).toHaveBeenCalledExactlyOnceWith({ bound: true })
    expect(daily).not.toHaveBeenCalled()
  })

  it('runs every task sharing a cron and ignores unknown crons', async () => {
    const first = vi.fn()
    const second = vi.fn()
    const scheduler = createNativeScheduler([
      { name: 'first', cron: '* * * * *', run: first },
      { name: 'second', cron: '* * * * *', run: second },
    ])

    await scheduler.dispatch('* * * * *', {})
    await scheduler.dispatch('5 4 * * *', {})

    expect(first).toHaveBeenCalledOnce()
    expect(second).toHaveBeenCalledOnce()
  })

  it('isolates failing tasks, logs them and rethrows after all ran', async () => {
    const logger = { error: vi.fn() }
    const healthy = vi.fn()
    const boom = new Error('boom')
    const scheduler = createNativeScheduler(
      [
        {
          name: 'sync',
          cron: '* * * * *',
          run: () => {
            throw boom
          },
        },
        {
          name: 'async',
          cron: '* * * * *',
          run: async () => {
            throw new Error('late')
          },
        },
        { name: 'healthy', cron: '* * * * *', run: healthy },
      ],
      { logger },
    )

    await expect(scheduler.dispatch('* * * * *', {})).rejects.toBeInstanceOf(AggregateError)

    expect(healthy).toHaveBeenCalledOnce()
    expect(logger.error).toHaveBeenCalledTimes(2)
    expect(logger.error).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ task: 'sync', error: boom }),
    )
  })

  it('registers unique names with crons that have a next run on a pinned clock', () => {
    const pinned = new Date('2026-01-31T23:59:30.000Z')

    expect(new Set(schedules.map((task) => task.name)).size).toBe(schedules.length)
    for (const task of schedules) {
      expect(new Cron(task.cron).nextRun(pinned), task.name).toBeInstanceOf(Date)
    }
  })
})
`

export const schedulerClientFile = (runtime: Manifest['runtime']) =>
  runtime === 'node'
    ? `import { Cron } from 'croner'
import { schedules } from '../../schedules.generated'
import { createNativeScheduler } from '../adapters/native-scheduler.adapter'
import type { Scheduler } from '../ports/scheduler.port'

const scheduler = createNativeScheduler(schedules)

export function getScheduler(_env: object = {}): Scheduler {
  return scheduler
}

export function startScheduler(env: NodeJS.ProcessEnv = process.env): () => void {
  const crons = [...new Set(schedules.map((task) => task.cron))]
  const jobs = crons.map(
    (cron) =>
      new Cron(cron, { timezone: 'UTC', protect: true, catch: true }, () =>
        scheduler.dispatch(cron, env),
      ),
  )
  return () => {
    for (const job of jobs) job.stop()
  }
}
`
    : `import { schedules } from '../../schedules.generated'
import { createNativeScheduler } from '../adapters/native-scheduler.adapter'
import type { Scheduler } from '../ports/scheduler.port'

const scheduler = createNativeScheduler(schedules)

export function getScheduler(_env: object = {}): Scheduler {
  return scheduler
}

export const scheduledHandler: ExportedHandlerScheduledHandler<CloudflareBindings> = async (
  controller,
  env,
) => {
  await scheduler.dispatch(controller.cron, env)
}
`

const wrapSignature = (head: string, param: string, tail: string) => {
  const line = `${head}(${param})${tail}`
  return line.length <= 100 ? line : `${head}(\n  ${param},\n)${tail}`
}

export const scheduleFile = (name: string) => {
  const { run } = scheduleNames(name)
  return `${wrapSignature(`export async function ${run}`, '_env: object', ': Promise<void> {}')}
`
}

export const scheduleTestFile = (name: string) => {
  const { run } = scheduleNames(name)
  return `import { Cron } from 'croner'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { schedules } from '../schedules.generated'
import { getScheduler } from '../shared/scheduler/client'
import { ${run} } from './${name}.schedule'

vi.mock('./${name}.schedule', () => ({
  ${run}: vi.fn(),
}))

const name = '${name}'
const task = schedules.find((candidate) => candidate.name === name)

describe(name, () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('is registered and runs when its cron is dispatched', async () => {
    if (!task) throw new Error('schedule is not registered')

    await getScheduler().dispatch(task.cron, {})

    expect(${run}).toHaveBeenCalledExactlyOnceWith({})
  })

  it('has a next run after the pinned clock', () => {
    if (!task) throw new Error('schedule is not registered')
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-31T23:59:30.000Z'))

    expect(new Cron(task.cron).nextRun(new Date())).toBeInstanceOf(Date)
  })
})
`
}

const byBiomeOrder = (left: string, right: string) =>
  `${left}_`.localeCompare(`${right}_`, 'en', { numeric: true })

export const schedulesRegistryFile = (schedules: Manifest['schedules']) => {
  const sorted = schedules.map(({ name }) => name).sort(byBiomeOrder)
  const imports = [
    ...sorted.map(
      (name) => `import { ${scheduleNames(name).run} } from './schedules/${name}.schedule'`,
    ),
    "import type { ScheduledTask } from './shared/ports/scheduler.port'",
  ]
  const entries = schedules.map(
    ({ name, cron }) =>
      `  {\n    name: '${name}',\n    cron: '${cron}',\n    run: ${scheduleNames(name).run},\n  },\n`,
  )
  const list = schedules.length === 0 ? '[]' : `[\n${entries.join('')}]`
  return `${imports.join('\n')}

export const schedules: ScheduledTask[] = ${list}
`
}

export const schedulerFiles = (manifest: Manifest): Record<string, string> => ({
  [SCHEDULER_PORT_PATH]: schedulerPort(),
  [NATIVE_SCHEDULER_ADAPTER_PATH]: nativeSchedulerAdapter(),
  [NATIVE_SCHEDULER_TEST_PATH]: nativeSchedulerTestFile(),
  [SCHEDULER_CLIENT_PATH]: schedulerClientFile(manifest.runtime),
  [SCHEDULES_REGISTRY_PATH]: schedulesRegistryFile(manifest.schedules),
})

export const scheduleFiles = (name: string): Record<string, string> => ({
  [scheduleFilePath(name)]: scheduleFile(name),
  [scheduleTestFilePath(name)]: scheduleTestFile(name),
})

export const schedulerHints = (_packageManager: string, manifest: Manifest) => {
  if (manifest.runtime === 'node') {
    return [
      'scheduler: tasks run in UTC, croner syntax (L, W, # and names) is a superset of Cloudflare cron. Every replica of the app runs every task. Run a single instance or guard the task with a lock when you scale out',
    ]
  }
  const crons = [...new Set(manifest.schedules.map(({ cron }) => cron))]
  return [
    `wrangler.jsonc: add "triggers": { "crons": [${crons.map((cron) => `"${cron}"`).join(', ')}] } so every schedule cron fires the scheduled handler (kivo g schedule prints the list)`,
    'scheduler: a Cron Trigger can fire more than once for the same time and tasks run in whichever isolate receives it, so make tasks idempotent',
  ]
}

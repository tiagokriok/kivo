import type { ScheduledTask, Scheduler } from '../ports/scheduler.port'

export type SchedulerErrorLogger = {
  error(message: string, fields?: Record<string, unknown>): void
}

const consoleErrorLogger: SchedulerErrorLogger = {
  error: (message, fields) => console.error(message, fields),
}

export function createNativeScheduler(
  tasks: ScheduledTask[],
  options: {
    logger?: SchedulerErrorLogger
  } = {},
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
        throw new AggregateError(errors, `${errors.length} scheduled task(s) failed`)
      }
    },
  }
}

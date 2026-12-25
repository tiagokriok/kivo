import { schedules } from '../../schedules.generated'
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

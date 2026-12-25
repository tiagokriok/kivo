import { runPurgeExpired } from './schedules/purge-expired.schedule'
import type { ScheduledTask } from './shared/ports/scheduler.port'

export const schedules: ScheduledTask[] = [
  {
    name: 'purge-expired',
    cron: '17 4 * * *',
    run: runPurgeExpired,
  },
]

import { app } from './app'
import { queueHandler } from './shared/queue/client'
import { scheduledHandler } from './shared/scheduler/client'

export const handlers = {
  fetch: app.fetch,
  queue: queueHandler,
  scheduled: scheduledHandler,
}

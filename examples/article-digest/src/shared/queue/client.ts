import { z } from 'zod'
import { getConfig } from '../../config'
import { jobs } from '../../jobs.generated'
import {
  createCloudflareQueue,
  createQueueConsumer,
  type QueueProducer,
} from '../adapters/cloudflare-queue.adapter'
import type { JobMap, Queue } from '../ports/queue.port'

const producerSchema = z.custom<QueueProducer>(
  (value) => typeof value === 'object' && value !== null && 'send' in value,
)

const queues = new WeakMap<object, Queue<typeof jobs>>()

export function getQueue(env: object = {}): Queue<typeof jobs> {
  const cached = queues.get(env)
  if (cached) return cached
  const { queueBinding } = getConfig(env)
  const binding = producerSchema.safeParse((env as Record<string, unknown>)[queueBinding])
  if (!binding.success) {
    throw new Error(
      `Queue binding "${queueBinding}" not found. Declare it under queues.producers in wrangler.jsonc`,
    )
  }
  const queue = createCloudflareQueue(jobs, binding.data)
  queues.set(env, queue)
  return queue
}

const consume = createQueueConsumer(jobs)

export const queueHandler: ExportedHandlerQueueHandler<CloudflareBindings> = async (batch, env) => {
  const queue = getQueue(env) as Queue<JobMap>
  await consume(batch, { env, enqueue: (job, payload) => queue.enqueue(job, payload) })
}

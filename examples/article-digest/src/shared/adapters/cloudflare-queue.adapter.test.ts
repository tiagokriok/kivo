import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import {
  createCloudflareQueue,
  createQueueConsumer,
  exponentialRetryDelay,
  MAX_RETRY_DELAY_SECONDS,
  type QueueMessage,
} from './cloudflare-queue.adapter'

const schema = z.object({ id: z.string() })

const message = (body: unknown, attempts = 1) => {
  const ack = vi.fn()
  const retry = vi.fn()
  const value: QueueMessage = { body, attempts, ack, retry }
  return { value, ack, retry }
}

describe('cloudflare queue producer', () => {
  it('sends the job and payload to the binding', async () => {
    const producer = { send: vi.fn() }
    const queue = createCloudflareQueue({ greet: { schema, handler: vi.fn() } }, producer)

    await queue.enqueue('greet', { id: 'u1' })

    expect(producer.send).toHaveBeenCalledExactlyOnceWith({ job: 'greet', payload: { id: 'u1' } })
  })

  it('rejects an invalid payload or unknown job without sending', async () => {
    const producer = { send: vi.fn() }
    const queue = createCloudflareQueue({ greet: { schema, handler: vi.fn() } }, producer)

    await expect(queue.enqueue('greet', { id: 1 } as never)).rejects.toThrow()
    await expect(queue.enqueue('nope' as never, {} as never)).rejects.toThrow(/unknown job/)

    expect(producer.send).not.toHaveBeenCalled()
  })
})

describe('cloudflare queue consumer', () => {
  const scope = { env: { QUEUE: 'binding' }, enqueue: vi.fn() }

  it('runs the handler by job name and acks the message', async () => {
    const handler = vi.fn()
    const consume = createQueueConsumer({ greet: { schema, handler } })
    const ok = message({ job: 'greet', payload: { id: 'u1' } })

    await consume({ messages: [ok.value] }, scope)

    expect(handler).toHaveBeenCalledExactlyOnceWith({ id: 'u1' }, { ...scope, attempt: 1 })
    expect(ok.ack).toHaveBeenCalledOnce()
    expect(ok.retry).not.toHaveBeenCalled()
  })

  it('hands the handler the env and the delivery attempt', async () => {
    const handler = vi.fn()
    const consume = createQueueConsumer({ greet: { schema, handler } })
    const second = message({ job: 'greet', payload: { id: 'u1' } }, 2)

    await consume({ messages: [second.value] }, scope)

    expect(handler).toHaveBeenCalledExactlyOnceWith({ id: 'u1' }, { ...scope, attempt: 2 })
  })

  it('retries a failing message with backoff and keeps processing the batch', async () => {
    const logger = { error: vi.fn() }
    const healthy = vi.fn()
    const consume = createQueueConsumer(
      {
        failing: { schema, handler: vi.fn().mockRejectedValue(new Error('failure')) },
        healthy: { schema, handler: healthy },
      },
      { logger },
    )
    const bad = message({ job: 'failing', payload: { id: 'u1' } }, 3)
    const good = message({ job: 'healthy', payload: { id: 'u2' } })

    await consume({ messages: [bad.value, good.value] }, scope)

    expect(bad.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 8 })
    expect(bad.ack).not.toHaveBeenCalled()
    expect(good.ack).toHaveBeenCalledOnce()
    expect(healthy).toHaveBeenCalledOnce()
    expect(logger.error).toHaveBeenCalledOnce()
  })

  it('logs and acks an invalid payload, retries an unknown job', async () => {
    const logger = { error: vi.fn() }
    const consume = createQueueConsumer({ greet: { schema, handler: vi.fn() } }, { logger })
    const invalid = message({ job: 'greet', payload: { id: 1 } })
    const unknown = message({ job: 'nope', payload: {} })

    await consume({ messages: [invalid.value, unknown.value] }, scope)

    expect(invalid.ack).toHaveBeenCalledOnce()
    expect(invalid.retry).not.toHaveBeenCalled()
    expect(unknown.retry).toHaveBeenCalledOnce()
    expect(logger.error).toHaveBeenCalledTimes(2)
  })

  it('drops a message that is not a job envelope', async () => {
    const logger = { error: vi.fn() }
    const consume = createQueueConsumer({}, { logger })
    const stray = message('hello')

    await consume({ messages: [stray.value] }, scope)

    expect(stray.ack).toHaveBeenCalledOnce()
    expect(stray.retry).not.toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledOnce()
  })

  it('caps the default backoff', () => {
    expect(exponentialRetryDelay(1)).toBe(2)
    expect(exponentialRetryDelay(0)).toBe(2)
    expect(exponentialRetryDelay(50)).toBe(MAX_RETRY_DELAY_SECONDS)
  })
})

import { describe, expect, it, vi } from 'vitest'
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

  it('hands the handler the env and the attempt number', async () => {
    const env = { APP_ENV: 'test' }
    const handler = vi
      .fn()
      .mockRejectedValueOnce(new Error('failure'))
      .mockResolvedValueOnce(undefined)
    const queue = createMemoryQueue(
      { greet: { schema, handler } },
      { env, logger: { error: vi.fn() } },
    )

    await queue.enqueue('greet', { id: 'u1' })
    await queue.idle()

    expect(handler.mock.calls.map(([, ctx]) => ctx.attempt)).toEqual([1, 2])
    expect(handler.mock.calls[0]?.[1].env).toBe(env)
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

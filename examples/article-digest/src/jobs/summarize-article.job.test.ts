import { afterEach, describe, expect, it, vi } from 'vitest'
import { jobs } from '../jobs.generated'
import { createMemoryQueue } from '../shared/adapters/memory-queue.adapter'
import { dispatchJob } from '../shared/queue/dispatch'
import { summarizeArticleJob } from './summarize-article.job'

describe('summarize-article job', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('runs end to end through the shared queue', async () => {
    const handler = vi.spyOn(summarizeArticleJob, 'handler')

    await createMemoryQueue(jobs).enqueue('summarize-article', { id: 'job_1' })

    await vi.waitFor(() =>
      expect(handler).toHaveBeenCalledExactlyOnceWith({ id: 'job_1' }, expect.anything()),
    )
  })

  it('rejects an invalid payload at enqueue', async () => {
    const handler = vi.spyOn(summarizeArticleJob, 'handler')

    await expect(
      createMemoryQueue(jobs).enqueue('summarize-article', {} as never),
    ).rejects.toThrow()

    expect(handler).not.toHaveBeenCalled()
  })

  it('rejects an invalid payload at consume', async () => {
    const handler = vi.spyOn(summarizeArticleJob, 'handler')

    const ctx = { env: {}, attempt: 1, enqueue: vi.fn() }
    const consumed = dispatchJob(jobs, 'summarize-article', {}, ctx)

    await expect(consumed).rejects.toThrow()

    expect(handler).not.toHaveBeenCalled()
  })

  it('lets a handler enqueue another job through ctx', async () => {
    const child = vi.fn()
    const queue = createMemoryQueue({
      parent: {
        schema: summarizeArticleJob.schema,
        handler: (payload, ctx) => ctx.enqueue('child', payload),
      },
      child: {
        schema: summarizeArticleJob.schema,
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
        'summarize-article': {
          schema: summarizeArticleJob.schema,
          handler,
        },
      },
      { logger, maxAttempts: 2 },
    )

    await queue.enqueue('summarize-article', { id: 'job_1' })
    await queue.idle()

    expect(handler).toHaveBeenCalledTimes(2)
    expect(logger.error).toHaveBeenCalledTimes(2)
  })
})

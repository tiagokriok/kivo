import { describe, expect, it, vi } from 'vitest'
import type { Admission } from '../../domain/ports/summary-quota.port'
import { anArticle, stubRepository } from '../../testing'
import { createSubmitArticle } from './submit-article.use-case'

const input = { ownerId: 'ana', visitor: '203.0.113.1', url: 'https://example.com/post#intro' }

const setup = (admission: Admission = 'ok') => {
  const create = vi.fn(async (_ownerId: string, url: string) => anArticle({ url }))
  const remove = vi.fn(async () => true)
  const admit = vi.fn(async () => admission)
  const enqueueSummary = vi.fn(async (_id: string) => {})
  const submitArticle = createSubmitArticle({
    articleRepository: stubRepository({ create, remove }),
    summaryQuota: { admit, spendModelCall: async () => true },
    enqueueSummary,
  })
  return { submitArticle, create, remove, admit, enqueueSummary }
}

describe('submitArticle', () => {
  it('saves the link and queues its summary', async () => {
    const { submitArticle, create, enqueueSummary } = setup()

    const result = await submitArticle.execute(input)

    expect(result).toMatchObject({ ok: true, article: { status: 'queued' } })
    expect(create).toHaveBeenCalledExactlyOnceWith('ana', 'https://example.com/post')
    expect(enqueueSummary).toHaveBeenCalledExactlyOnceWith('article-1')
  })

  it('refuses a private link without using the quota', async () => {
    const { submitArticle, admit } = setup()

    const result = await submitArticle.execute({ ...input, url: 'https://10.0.0.1/' })

    expect(result).toEqual({ ok: false, error: 'invalid_url' })
    expect(admit).not.toHaveBeenCalled()
  })

  it.each(['visitor_limit', 'daily_limit'] as const)('stops at the %s', async (admission) => {
    const { submitArticle, create, enqueueSummary } = setup(admission)

    expect(await submitArticle.execute(input)).toEqual({ ok: false, error: admission })
    expect(create).not.toHaveBeenCalled()
    expect(enqueueSummary).not.toHaveBeenCalled()
  })

  it('does not keep an article it could not queue', async () => {
    const { submitArticle, remove, enqueueSummary } = setup()
    enqueueSummary.mockRejectedValue(new Error('queue is down'))

    await expect(submitArticle.execute(input)).rejects.toThrow('queue is down')
    expect(remove).toHaveBeenCalledExactlyOnceWith('ana', 'article-1')
  })
})

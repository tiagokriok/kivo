import { describe, expect, it, vi } from 'vitest'
import { createFakeLanguageModel } from '../../../../shared/ai/fake-model'
import { AiError, type AiErrorCode } from '../../../../shared/ports/language-model.port'
import { ArticleFailure } from '../../domain/article-failure'
import { LONG_TEXT, stubRepository } from '../../testing'
import { createSummarizeArticle, MAX_ATTEMPTS } from './summarize-article.use-case'

const DIGEST = { title: 'Queues', summary: 'They help.', keyPoints: ['One', 'Two', 'Three'] }

type Options = {
  settled?: boolean
  fetchError?: ArticleFailure
  budget?: boolean
  object?: unknown
  aiError?: AiError
}

const setup = (options: Options = {}) => {
  const complete = vi.fn(async () => {})
  const fail = vi.fn(async () => {})
  const spendModelCall = vi.fn(async () => options.budget ?? true)
  const { model, calls } = createFakeLanguageModel({
    object: options.object ?? DIGEST,
    ...(options.aiError ? { error: options.aiError } : {}),
  })
  const summarizeArticle = createSummarizeArticle({
    articleRepository: stubRepository({
      startProcessing: async () => (options.settled ? undefined : { url: 'https://example.com/' }),
      complete,
      fail,
    }),
    articleFetcher: {
      fetch: async () => {
        if (options.fetchError) throw options.fetchError
        return { title: 'Queues', text: LONG_TEXT }
      },
    },
    summaryQuota: { admit: async () => 'ok', spendModelCall },
    languageModel: model,
  })
  const run = (attempt = 1) => summarizeArticle.execute({ id: 'article-1', attempt })
  return { run, complete, fail, calls, spendModelCall }
}

describe('summarizeArticle', () => {
  it('saves the digest of the page', async () => {
    const { run, complete, calls } = setup()

    await run()

    expect(complete).toHaveBeenCalledExactlyOnceWith('article-1', DIGEST)
    expect(calls).toHaveLength(1)
    expect(calls[0]?.messages).toEqual([{ role: 'user', content: `Queues\n\n${LONG_TEXT}` }])
  })

  it('keeps the page out of the system prompt', async () => {
    const { run, calls } = setup()

    await run()

    expect(calls[0]?.system).not.toContain(LONG_TEXT)
  })

  it('keeps five key points at most', async () => {
    const keyPoints = ['1', '2', '3', '4', '5', '6']
    const { run, complete } = setup({ object: { ...DIGEST, keyPoints } })

    await run()

    expect(complete).toHaveBeenCalledWith('article-1', {
      ...DIGEST,
      keyPoints: keyPoints.slice(0, 5),
    })
  })

  it('does nothing when a second delivery finds the article settled', async () => {
    const { run, calls, spendModelCall } = setup({ settled: true })

    await run()

    expect(calls).toHaveLength(0)
    expect(spendModelCall).not.toHaveBeenCalled()
  })

  it('does not call the model past the daily limit', async () => {
    const { run, fail, calls } = setup({ budget: false })

    await run()

    expect(calls).toHaveLength(0)
    expect(fail).toHaveBeenCalledExactlyOnceWith('article-1', 'daily_limit')
  })

  it('fails right away on a page it will never read', async () => {
    const { run, fail, spendModelCall } = setup({
      fetchError: new ArticleFailure('unsupported_page'),
    })

    await run()

    expect(fail).toHaveBeenCalledExactlyOnceWith('article-1', 'unsupported_page')
    expect(spendModelCall).not.toHaveBeenCalled()
  })

  it('throws for the queue to retry, then records the failure on the last attempt', async () => {
    const fetchError = new ArticleFailure('fetch_failed', { retryable: true })
    const { run, fail } = setup({ fetchError })

    await expect(run(MAX_ATTEMPTS - 1)).rejects.toBe(fetchError)
    expect(fail).not.toHaveBeenCalled()

    await run(MAX_ATTEMPTS)
    expect(fail).toHaveBeenCalledExactlyOnceWith('article-1', 'fetch_failed')
  })

  it.each<[AiErrorCode, boolean]>([
    ['overloaded', true],
    ['rate_limited', true],
    ['timeout', true],
    ['invalid_output', false],
    ['auth', false],
  ])('handles the model error %s, retry: %s', async (code, retries) => {
    const { run, fail } = setup({ aiError: new AiError(code, 'no') })

    if (retries) await expect(run()).rejects.toThrow(ArticleFailure)
    else await run()

    expect(fail).toHaveBeenCalledTimes(retries ? 0 : 1)
  })
})

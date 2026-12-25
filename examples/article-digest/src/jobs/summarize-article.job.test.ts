import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { jobs } from '../jobs.generated'
import { createDrizzleArticleRepository } from '../modules/articles/adapters/outbound/drizzle-article-repository.adapter'
import { MAX_ATTEMPTS } from '../modules/articles/application/use-cases/summarize-article.use-case'
import {
  type ArticlesTestDb,
  addGuest,
  aPage,
  createArticlesTestDb,
  htmlResponse,
} from '../modules/articles/testing'
import { queueHandler } from '../shared/queue/client'
import { dispatchJob } from '../shared/queue/dispatch'

const DIGEST = { title: 'Queues', summary: 'They help.', keyPoints: ['One', 'Two', 'Three'] }

describe('summarize-article job', () => {
  let db: ArticlesTestDb
  let articleId: string
  const run = vi.fn()

  beforeEach(async () => {
    db = await createArticlesTestDb()
    await addGuest(db, 'ana')
    const article = await createDrizzleArticleRepository(db).create('ana', 'https://example.com/')
    articleId = article.id
    run.mockReset().mockResolvedValue({ response: DIGEST })
    vi.stubGlobal('fetch', async () => htmlResponse(aPage()))
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const saved = () => createDrizzleArticleRepository(db).getById('ana', articleId)

  // What Cloudflare does with one message, against a real D1 and a fake AI binding.
  const deliver = async (attempts: number, body: unknown = undefined) => {
    const message = {
      body: body ?? { job: 'summarize-article', payload: { id: articleId } },
      attempts,
      ack: vi.fn(),
      retry: vi.fn(),
    }
    const env = { DB: db.$client, AI: { run }, QUEUE: { send: vi.fn() } }
    await queueHandler(
      { messages: [message] } as never,
      env as never,
      { waitUntil: vi.fn() } as never,
    )
    return message
  }

  it('calls Workers AI from the queue and saves the digest', async () => {
    const message = await deliver(1)

    expect(run).toHaveBeenCalledTimes(1)
    expect(run.mock.calls[0]?.[1]).toMatchObject({
      response_format: { type: 'json_schema' },
      messages: [{ role: 'system' }, { role: 'user' }],
    })
    expect(message.ack).toHaveBeenCalledOnce()
    expect(await saved()).toMatchObject({ status: 'done', digest: DIGEST })
  })

  it('does not call the model again when the message is delivered twice', async () => {
    await deliver(1)
    await deliver(1)

    expect(run).toHaveBeenCalledTimes(1)
  })

  it('retries a site that is down, then marks the article as failed', async () => {
    vi.stubGlobal('fetch', async () => new Response('down', { status: 503 }))

    const first = await deliver(1)
    expect(first.retry).toHaveBeenCalledOnce()
    expect(await saved()).toMatchObject({ status: 'processing' })

    const last = await deliver(MAX_ATTEMPTS)
    expect(last.ack).toHaveBeenCalledOnce()
    expect(await saved()).toMatchObject({ status: 'failed', failure: 'fetch_failed' })
    expect(run).not.toHaveBeenCalled()
  })

  it('ignores an article its owner deleted meanwhile', async () => {
    await createDrizzleArticleRepository(db).remove('ana', articleId)

    const message = await deliver(1)

    expect(message.ack).toHaveBeenCalledOnce()
    expect(run).not.toHaveBeenCalled()
  })

  it('rejects an invalid payload at consume', async () => {
    const ctx = { env: {}, attempt: 1, enqueue: vi.fn() }

    await expect(dispatchJob(jobs, 'summarize-article', {}, ctx)).rejects.toThrow()
  })
})

import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'
import type { AppEnv } from '../../../../env'
import type {
  SubmitArticleInput,
  SubmitArticleResult,
} from '../../application/use-cases/submit-article.use-case'
import { anArticle } from '../../testing'
import { createArticlesController } from './articles.controller'

const article = anArticle()
const isAna = (ownerId: string) => ownerId === 'ana'

const setup = (submitResult: SubmitArticleResult = { ok: true, article }) => {
  const submit = vi.fn(async (_input: SubmitArticleInput) => submitResult)
  const controller = createArticlesController(() => ({
    listArticles: { execute: async (ownerId) => (isAna(ownerId) ? [article] : []) },
    getArticle: {
      execute: async (ownerId, id) => (isAna(ownerId) && id === article.id ? article : undefined),
    },
    submitArticle: { execute: submit },
    deleteArticle: { execute: async (ownerId, id) => isAna(ownerId) && id === article.id },
  }))
  const as = (id: string) =>
    new Hono<AppEnv>()
      .use(async (c, next) => {
        c.set('user', { id })
        await next()
      })
      .route('/', controller)
  return { controller, submit, ana: as('ana'), bia: as('bia') }
}

const post = (body: unknown) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.7' },
  body: JSON.stringify(body),
})

describe('articles controller', () => {
  it('answers 401 without a user', async () => {
    const { controller } = setup()

    expect((await controller.request('/')).status).toBe(401)
    expect((await controller.request('/', post({ url: article.url }))).status).toBe(401)
  })

  it('serves each user only their own articles', async () => {
    const { ana, bia } = setup()

    expect(await (await ana.request('/')).json()).toEqual([article])
    expect(await (await ana.request('/article-1')).json()).toEqual(article)
    expect(await (await bia.request('/')).json()).toEqual([])
    expect((await bia.request('/article-1')).status).toBe(404)
    expect((await bia.request('/article-1', { method: 'DELETE' })).status).toBe(404)
  })

  it('accepts a link for the signed-in user and their network', async () => {
    const { ana, submit } = setup()

    const response = await ana.request('/', post({ url: article.url }))

    expect(response.status).toBe(202)
    expect(await response.json()).toEqual(article)
    expect(submit).toHaveBeenCalledExactlyOnceWith({
      ownerId: 'ana',
      visitor: '203.0.113.7',
      url: article.url,
    })
  })

  it.each([
    ['invalid_url', 400],
    ['visitor_limit', 429],
    ['daily_limit', 429],
  ] as const)('answers %s with %i', async (error, status) => {
    const { ana } = setup({ ok: false, error })

    const response = await ana.request('/', post({ url: article.url }))

    expect(response.status).toBe(status)
    expect(await response.json()).toEqual({ error })
  })

  it('refuses a body without a link', async () => {
    const { ana, submit } = setup()

    expect((await ana.request('/', post({}))).status).toBe(400)
    expect(submit).not.toHaveBeenCalled()
  })

  it('deletes an article', async () => {
    const { ana } = setup()

    expect((await ana.request('/article-1', { method: 'DELETE' })).status).toBe(204)
  })
})

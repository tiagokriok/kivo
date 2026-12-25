import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import type { AppEnv } from '../../../../env'
import type { Article } from '../../domain/entities/article.entity'
import { createArticlesController } from './articles.controller'

const item: Article = { id: '1', name: 'first' }

const services = {
  listArticles: { execute: async () => [item] },
  getArticle: {
    execute: async (id: string) => (id === item.id ? item : undefined),
  },
}

const controller = createArticlesController(() => services)

const app = new Hono<AppEnv>()
  .use(async (c, next) => {
    c.set('user', { id: 'user-1' })
    await next()
  })
  .route('/', controller)

describe('articles controller', () => {
  it('lists items', async () => {
    const response = await app.request('/')

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual([item])
  })

  it('gets an item by id', async () => {
    const response = await app.request('/1')

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(item)
  })

  it('returns 404 for an unknown id', async () => {
    const response = await app.request('/missing')

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: 'Not found' })
  })

  it('returns 401 without a user', async () => {
    const response = await controller.request('/')

    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'Unauthorized' })
  })
})

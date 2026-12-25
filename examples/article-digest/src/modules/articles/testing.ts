import * as authSchema from '../../shared/auth/auth.schema'
import { createTestDb } from '../../shared/db/test-db'
import * as articleSchema from './adapters/outbound/article.schema'
import * as usageSchema from './adapters/outbound/daily-usage.schema'
import type { Article } from './domain/entities/article.entity'
import type { ArticleRepository } from './domain/ports/article-repository.port'

export const createArticlesTestDb = () =>
  createTestDb({ ...authSchema, ...articleSchema, ...usageSchema })

export type ArticlesTestDb = Awaited<ReturnType<typeof createArticlesTestDb>>

export const addGuest = async (db: ArticlesTestDb, id: string, createdAt = new Date()) => {
  await db
    .insert(authSchema.user)
    .values({ id, name: 'Anonymous', email: `${id}@guest.example`, isAnonymous: true, createdAt })
}

export const anArticle = (overrides: Partial<Article> = {}): Article => ({
  id: 'article-1',
  url: 'https://example.com/post',
  status: 'queued',
  digest: null,
  failure: null,
  createdAt: '2026-12-25T12:00:00.000Z',
  ...overrides,
})

const notUsed = async (): Promise<never> => {
  throw new Error('not expected in this test')
}

export const stubRepository = (methods: Partial<ArticleRepository>): ArticleRepository => ({
  list: notUsed,
  getById: notUsed,
  create: notUsed,
  remove: notUsed,
  startProcessing: notUsed,
  complete: notUsed,
  fail: notUsed,
  ...methods,
})

export const LONG_TEXT = 'Queues move slow work out of the request. '.repeat(10).trim()

export const aPage = (body = `<p>${LONG_TEXT}</p>`) =>
  `<html><head><title>A post about queues</title></head><body>${body}</body></html>`

export const htmlResponse = (html: string, init: ResponseInit = {}) =>
  new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' }, ...init })

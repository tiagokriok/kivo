import { beforeEach, describe, expect, it } from 'vitest'
import type { ArticleRepository } from '../../domain/ports/article-repository.port'
import { addGuest, createArticlesTestDb } from '../../testing'
import { createDrizzleArticleRepository } from './drizzle-article-repository.adapter'

const LINK = 'https://example.com/post'
const DIGEST = { title: 'Title', summary: 'Summary', keyPoints: ['Point'] }

describe('drizzleArticleRepository', () => {
  let repository: ArticleRepository

  beforeEach(async () => {
    const db = await createArticlesTestDb()
    await addGuest(db, 'ana')
    await addGuest(db, 'bia')
    repository = createDrizzleArticleRepository(db)
  })

  it('creates a queued article and reads it back', async () => {
    const created = await repository.create('ana', LINK)

    expect(created).toEqual({
      id: expect.any(String),
      url: LINK,
      status: 'queued',
      digest: null,
      failure: null,
      createdAt: expect.any(String),
    })
    expect(await repository.getById('ana', created.id)).toEqual(created)
    expect(await repository.list('ana')).toEqual([created])
  })

  it('hides an article from every other user', async () => {
    const { id } = await repository.create('ana', LINK)

    expect(await repository.list('bia')).toEqual([])
    expect(await repository.getById('bia', id)).toBeUndefined()
    expect(await repository.remove('bia', id)).toBe(false)
    expect(await repository.getById('ana', id)).toBeDefined()
  })

  it('lets the owner remove an article', async () => {
    const { id } = await repository.create('ana', LINK)

    expect(await repository.remove('ana', id)).toBe(true)
    expect(await repository.remove('ana', id)).toBe(false)
  })

  it('processes an article until it is done, then leaves it alone', async () => {
    const { id } = await repository.create('ana', LINK)

    expect(await repository.startProcessing(id)).toEqual({ url: LINK })
    // A retry starts from processing.
    expect(await repository.startProcessing(id)).toEqual({ url: LINK })
    await repository.complete(id, DIGEST)

    expect(await repository.startProcessing(id)).toBeUndefined()
    expect(await repository.getById('ana', id)).toMatchObject({ status: 'done', digest: DIGEST })
  })

  it('records why an article failed', async () => {
    const { id } = await repository.create('ana', LINK)

    await repository.fail(id, 'fetch_failed')

    expect(await repository.startProcessing(id)).toBeUndefined()
    expect(await repository.getById('ana', id)).toMatchObject({
      status: 'failed',
      failure: 'fetch_failed',
    })
  })
})

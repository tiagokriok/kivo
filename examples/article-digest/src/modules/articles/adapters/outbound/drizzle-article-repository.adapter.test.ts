import { describe, expect, it } from 'vitest'
import { createTestDb } from '../../../../shared/db/test-db'
import * as schema from './article.schema'
import { createDrizzleArticleRepository } from './drizzle-article-repository.adapter'

const createRepository = async () => {
  const db = await createTestDb(schema)
  return createDrizzleArticleRepository(db)
}

describe('drizzleArticleRepository', () => {
  it('lists nothing when empty', async () => {
    expect(await (await createRepository()).list()).toEqual([])
  })

  it('returns undefined for an unknown id', async () => {
    expect(await (await createRepository()).getById('missing')).toBeUndefined()
  })
})

import { describe, expect, it } from 'vitest'
import type { Article } from '../../domain/entities/article.entity'
import { createGetArticle } from './get-article.use-case'

describe('getArticle', () => {
  const item: Article = { id: '1', name: 'first' }
  const articleRepository = {
    list: async () => [item],
    getById: async (id: string) => (id === item.id ? item : undefined),
  }
  const useCase = createGetArticle({ articleRepository })

  it('returns the item when it exists', async () => {
    expect(await useCase.execute('1')).toEqual(item)
  })

  it('returns undefined when it does not exist', async () => {
    expect(await useCase.execute('missing')).toBeUndefined()
  })
})

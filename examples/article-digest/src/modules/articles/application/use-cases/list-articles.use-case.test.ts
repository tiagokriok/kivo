import { describe, expect, it } from 'vitest'
import type { Article } from '../../domain/entities/article.entity'
import { createListArticles } from './list-articles.use-case'

describe('listArticles', () => {
  it('returns every item from the repository', async () => {
    const items: Article[] = [{ id: '1', name: 'first' }]
    const articleRepository = {
      list: async () => items,
      getById: async () => undefined,
    }
    const useCase = createListArticles({ articleRepository })

    expect(await useCase.execute()).toEqual(items)
  })
})

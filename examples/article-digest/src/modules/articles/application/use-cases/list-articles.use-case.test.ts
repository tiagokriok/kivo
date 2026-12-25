import { expect, it } from 'vitest'
import { anArticle, stubRepository } from '../../testing'
import { createListArticles } from './list-articles.use-case'

it('listArticles returns the articles of that owner', async () => {
  const article = anArticle()
  const articleRepository = stubRepository({
    list: async (ownerId) => (ownerId === 'ana' ? [article] : []),
  })
  const { execute } = createListArticles({ articleRepository })

  expect(await execute('ana')).toEqual([article])
  expect(await execute('bia')).toEqual([])
})

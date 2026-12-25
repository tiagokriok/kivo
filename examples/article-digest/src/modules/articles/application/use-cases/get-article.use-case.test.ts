import { expect, it } from 'vitest'
import { anArticle, stubRepository } from '../../testing'
import { createGetArticle } from './get-article.use-case'

it('getArticle asks for the article of that owner', async () => {
  const article = anArticle()
  const articleRepository = stubRepository({
    getById: async (ownerId, id) => (ownerId === 'ana' && id === article.id ? article : undefined),
  })
  const { execute } = createGetArticle({ articleRepository })

  expect(await execute('ana', article.id)).toEqual(article)
  expect(await execute('bia', article.id)).toBeUndefined()
})

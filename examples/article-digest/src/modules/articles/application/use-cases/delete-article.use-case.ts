import type { ArticleRepository } from '../../domain/ports/article-repository.port'

export type DeleteArticleDeps = {
  articleRepository: ArticleRepository
}

export function createDeleteArticle(_deps: DeleteArticleDeps) {
  return {
    execute: async () => {},
  }
}

export type DeleteArticle = ReturnType<typeof createDeleteArticle>

import type { ArticleRepository } from '../../domain/ports/article-repository.port'

export type DeleteArticleDeps = {
  articleRepository: ArticleRepository
}

export function createDeleteArticle(deps: DeleteArticleDeps) {
  return {
    execute: (ownerId: string, id: string) => deps.articleRepository.remove(ownerId, id),
  }
}

export type DeleteArticle = ReturnType<typeof createDeleteArticle>

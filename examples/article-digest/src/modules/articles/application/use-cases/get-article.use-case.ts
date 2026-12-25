import type { ArticleRepository } from '../../domain/ports/article-repository.port'

export type GetArticleDeps = {
  articleRepository: ArticleRepository
}

export function createGetArticle(deps: GetArticleDeps) {
  return {
    execute: (ownerId: string, id: string) => deps.articleRepository.getById(ownerId, id),
  }
}

export type GetArticle = ReturnType<typeof createGetArticle>

import type { ArticleRepository } from '../../domain/ports/article-repository.port'

export type GetArticleDeps = {
  articleRepository: ArticleRepository
}

export function createGetArticle(deps: GetArticleDeps) {
  return {
    execute: (id: string) => deps.articleRepository.getById(id),
  }
}

export type GetArticle = ReturnType<typeof createGetArticle>

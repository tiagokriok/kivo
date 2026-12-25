import type { ArticleRepository } from '../../domain/ports/article-repository.port'

export type ListArticlesDeps = {
  articleRepository: ArticleRepository
}

export function createListArticles(deps: ListArticlesDeps) {
  return {
    execute: () => deps.articleRepository.list(),
  }
}

export type ListArticles = ReturnType<typeof createListArticles>

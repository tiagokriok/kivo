import type { ArticleRepository } from '../../domain/ports/article-repository.port'

export type ListArticlesDeps = {
  articleRepository: ArticleRepository
}

export function createListArticles(deps: ListArticlesDeps) {
  return {
    execute: (ownerId: string) => deps.articleRepository.list(ownerId),
  }
}

export type ListArticles = ReturnType<typeof createListArticles>

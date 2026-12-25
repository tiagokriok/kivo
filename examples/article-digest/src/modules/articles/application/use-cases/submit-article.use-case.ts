import type { ArticleRepository } from '../../domain/ports/article-repository.port'
import type { SummaryQuota } from '../../domain/ports/summary-quota.port'

export type SubmitArticleDeps = {
  articleRepository: ArticleRepository
  summaryQuota: SummaryQuota
}

export function createSubmitArticle(_deps: SubmitArticleDeps) {
  return {
    execute: async () => {},
  }
}

export type SubmitArticle = ReturnType<typeof createSubmitArticle>

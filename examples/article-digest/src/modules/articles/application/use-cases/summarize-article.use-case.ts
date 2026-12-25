import type { ArticleFetcher } from '../../domain/ports/article-fetcher.port'
import type { ArticleRepository } from '../../domain/ports/article-repository.port'
import type { SummaryQuota } from '../../domain/ports/summary-quota.port'

export type SummarizeArticleDeps = {
  articleRepository: ArticleRepository
  articleFetcher: ArticleFetcher
  summaryQuota: SummaryQuota
}

export function createSummarizeArticle(_deps: SummarizeArticleDeps) {
  return {
    execute: async () => {},
  }
}

export type SummarizeArticle = ReturnType<typeof createSummarizeArticle>

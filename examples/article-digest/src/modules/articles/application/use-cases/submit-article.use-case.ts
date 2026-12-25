import { parseArticleUrl } from '../../domain/article-url'
import type { Article } from '../../domain/entities/article.entity'
import type { ArticleRepository } from '../../domain/ports/article-repository.port'
import type { SummaryQuota } from '../../domain/ports/summary-quota.port'

export type SubmitArticleDeps = {
  articleRepository: ArticleRepository
  summaryQuota: SummaryQuota
  enqueueSummary: (articleId: string) => Promise<void>
}

export type SubmitArticleInput = { ownerId: string; visitor: string; url: string }

export type SubmitArticleResult =
  | { ok: true; article: Article }
  | { ok: false; error: 'invalid_url' | 'visitor_limit' | 'daily_limit' }

export function createSubmitArticle(deps: SubmitArticleDeps) {
  return {
    async execute({ ownerId, visitor, url }: SubmitArticleInput): Promise<SubmitArticleResult> {
      const parsed = parseArticleUrl(url)
      if (!parsed) return { ok: false, error: 'invalid_url' }

      const admission = await deps.summaryQuota.admit(visitor)
      if (admission !== 'ok') return { ok: false, error: admission }

      const article = await deps.articleRepository.create(ownerId, parsed.href)
      try {
        await deps.enqueueSummary(article.id)
      } catch (error) {
        // Without a job the article would stay queued forever.
        await deps.articleRepository.remove(ownerId, article.id)
        throw error
      }
      return { ok: true, article }
    },
  }
}

export type SubmitArticle = ReturnType<typeof createSubmitArticle>

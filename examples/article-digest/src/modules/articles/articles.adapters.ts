import { getConfig } from '../../config'
import { getLimits } from '../../limits'
import { createDb } from '../../shared/db/client'
import { createD1SummaryQuota } from './adapters/outbound/d1-summary-quota.adapter'
import { createDrizzleArticleRepository } from './adapters/outbound/drizzle-article-repository.adapter'

// Shared by the routes and the queue job.
export function createArticlesAdapters(env: object) {
  const db = createDb(env)
  return {
    articleRepository: createDrizzleArticleRepository(db),
    summaryQuota: createD1SummaryQuota(db, {
      ...getLimits(env),
      secret: getConfig(env).betterAuthSecret,
    }),
  }
}

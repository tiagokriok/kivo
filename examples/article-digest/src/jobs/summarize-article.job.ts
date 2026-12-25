import { z } from 'zod'
import { createWebArticleFetcher } from '../modules/articles/adapters/outbound/web-article-fetcher.adapter'
import { createSummarizeArticle } from '../modules/articles/application/use-cases/summarize-article.use-case'
import { createArticlesAdapters } from '../modules/articles/articles.adapters'
import { getLanguageModel } from '../shared/ai/client'
import type { JobContext, JobDefinition } from '../shared/ports/queue.port'

export const summarizeArticleSchema = z.object({
  id: z.string(),
})

export type SummarizeArticlePayload = z.infer<typeof summarizeArticleSchema>

export const summarizeArticleJob = {
  schema: summarizeArticleSchema,
  async handler({ id }: SummarizeArticlePayload, ctx: JobContext): Promise<void> {
    const summarizeArticle = createSummarizeArticle({
      ...createArticlesAdapters(ctx.env),
      articleFetcher: createWebArticleFetcher(),
      languageModel: getLanguageModel(ctx.env),
    })
    await summarizeArticle.execute({ id, attempt: ctx.attempt })
  },
} satisfies JobDefinition<typeof summarizeArticleSchema>

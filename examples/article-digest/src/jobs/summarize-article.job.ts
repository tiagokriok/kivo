import { z } from 'zod'
import type { JobContext, JobDefinition } from '../shared/ports/queue.port'

export const summarizeArticleSchema = z.object({
  id: z.string(),
})

export type SummarizeArticlePayload = z.infer<typeof summarizeArticleSchema>

export const summarizeArticleJob = {
  schema: summarizeArticleSchema,
  async handler(_payload: SummarizeArticlePayload, _ctx: JobContext): Promise<void> {},
} satisfies JobDefinition<typeof summarizeArticleSchema>

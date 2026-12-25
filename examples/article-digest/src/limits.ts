import { z } from 'zod'

// Kept out of src/config.ts, which the Kivo CLI re-renders when a capability is added.
const limitsSchema = z.object({
  // Model calls per UTC day for the whole app. 0 turns new summaries off.
  DAILY_SUMMARY_LIMIT: z.coerce.number().int().nonnegative().default(40),
  VISITOR_DAILY_LIMIT: z.coerce.number().int().nonnegative().default(5),
})

export function getLimits(env: object) {
  const { DAILY_SUMMARY_LIMIT, VISITOR_DAILY_LIMIT } = limitsSchema.parse(env)
  return { dailyLimit: DAILY_SUMMARY_LIMIT, visitorLimit: VISITOR_DAILY_LIMIT }
}

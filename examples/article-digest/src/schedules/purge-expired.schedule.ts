import { and, eq, lt } from 'drizzle-orm'
import { dailyUsageTable } from '../modules/articles/adapters/outbound/daily-usage.schema'
import { user } from '../shared/auth/auth.schema'
import { createDb } from '../shared/db/client'

export const GUEST_RETENTION_DAYS = 7
const DAY_MS = 24 * 60 * 60 * 1000

// Deleting a guest also deletes their session and articles (on delete cascade).
export async function runPurgeExpired(env: object): Promise<void> {
  const db = createDb(env)
  const cutoff = new Date(Date.now() - GUEST_RETENTION_DAYS * DAY_MS)
  const today = new Date().toISOString().slice(0, 10)
  await db.delete(user).where(and(eq(user.isAnonymous, true), lt(user.createdAt, cutoff)))
  await db.delete(dailyUsageTable).where(lt(dailyUsageTable.day, today))
}

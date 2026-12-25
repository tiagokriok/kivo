import { and, eq, lt, sql } from 'drizzle-orm'
import type { Db } from '../../../../shared/db/client'
import type { SummaryQuota } from '../../domain/ports/summary-quota.port'
import { dailyUsageTable as table } from './daily-usage.schema'

const MODEL_CALLS = 'model-calls'

export type SummaryQuotaOptions = {
  dailyLimit: number
  visitorLimit: number
  // Keys the visitor hash, so the table never holds an IP address.
  secret: string
  now?: () => Date
}

const toHex = (bytes: ArrayBuffer) =>
  [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('')

const hash = async (secret: string, value: string) => {
  const encoder = new TextEncoder()
  const algorithm = { name: 'HMAC', hash: 'SHA-256' }
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), algorithm, false, [
    'sign',
  ])
  return toHex(await crypto.subtle.sign('HMAC', key, encoder.encode(value)))
}

export function createD1SummaryQuota(db: Db, options: SummaryQuotaOptions): SummaryQuota {
  const { dailyLimit, visitorLimit, secret, now = () => new Date() } = options
  const today = () => now().toISOString().slice(0, 10)

  // One statement checks and counts, so concurrent requests cannot pass the limit together.
  const take = async (day: string, subject: string, limit: number) => {
    if (limit <= 0) return false
    const taken = await db
      .insert(table)
      .values({ day, subject, count: 1 })
      .onConflictDoUpdate({
        target: [table.day, table.subject],
        set: { count: sql`${table.count} + 1` },
        setWhere: lt(table.count, limit),
      })
      .returning({ count: table.count })
      .all()
    return taken.length > 0
  }

  return {
    async admit(visitor) {
      const day = today()
      const calls = await db
        .select({ count: table.count })
        .from(table)
        .where(and(eq(table.day, day), eq(table.subject, MODEL_CALLS)))
        .get()
      if ((calls?.count ?? 0) >= dailyLimit) return 'daily_limit'
      const subject = `visitor:${await hash(secret, `${day}:${visitor}`)}`
      return (await take(day, subject, visitorLimit)) ? 'ok' : 'visitor_limit'
    },
    spendModelCall: () => take(today(), MODEL_CALLS, dailyLimit),
  }
}

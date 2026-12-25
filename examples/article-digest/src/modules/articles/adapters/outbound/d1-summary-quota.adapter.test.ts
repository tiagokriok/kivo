import { describe, expect, it } from 'vitest'
import { createArticlesTestDb } from '../../testing'
import { createD1SummaryQuota, type SummaryQuotaOptions } from './d1-summary-quota.adapter'
import { dailyUsageTable } from './daily-usage.schema'

const setup = async (options: Partial<SummaryQuotaOptions> = {}) => {
  const db = await createArticlesTestDb()
  const quota = createD1SummaryQuota(db, {
    dailyLimit: 3,
    visitorLimit: 2,
    secret: 'test-secret',
    ...options,
  })
  return { db, quota }
}

const times = (count: number) => Array.from({ length: count })

describe('d1SummaryQuota', () => {
  it('limits each visitor on their own', async () => {
    const { quota } = await setup()

    expect(await quota.admit('203.0.113.1')).toBe('ok')
    expect(await quota.admit('203.0.113.1')).toBe('ok')
    expect(await quota.admit('203.0.113.1')).toBe('visitor_limit')
    expect(await quota.admit('203.0.113.2')).toBe('ok')
  })

  it('never lets concurrent jobs pass the daily limit', async () => {
    const { quota } = await setup()

    const taken = await Promise.all(times(10).map(() => quota.spendModelCall()))

    expect(taken.filter(Boolean)).toHaveLength(3)
  })

  it('turns visitors away once the daily limit is spent', async () => {
    const { quota } = await setup({ dailyLimit: 1 })
    await quota.spendModelCall()

    expect(await quota.admit('203.0.113.1')).toBe('daily_limit')
  })

  it('is off with a daily limit of 0', async () => {
    const { quota } = await setup({ dailyLimit: 0 })

    expect(await quota.admit('203.0.113.1')).toBe('daily_limit')
    expect(await quota.spendModelCall()).toBe(false)
  })

  it('starts again the next day', async () => {
    let now = new Date('2026-12-25T23:59:00Z')
    const { quota } = await setup({ visitorLimit: 1, now: () => now })
    await quota.admit('203.0.113.1')
    expect(await quota.admit('203.0.113.1')).toBe('visitor_limit')

    now = new Date('2026-12-26T00:01:00Z')

    expect(await quota.admit('203.0.113.1')).toBe('ok')
  })

  it('does not store the address of the visitor', async () => {
    const { db, quota } = await setup()

    await quota.admit('203.0.113.1')

    const [row] = await db.select().from(dailyUsageTable).all()
    expect(row?.subject).toMatch(/^visitor:[0-9a-f]{64}$/)
  })
})

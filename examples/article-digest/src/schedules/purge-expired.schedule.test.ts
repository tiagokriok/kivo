import { expect, it } from 'vitest'
import { articlesTable } from '../modules/articles/adapters/outbound/article.schema'
import { dailyUsageTable } from '../modules/articles/adapters/outbound/daily-usage.schema'
import { createDrizzleArticleRepository } from '../modules/articles/adapters/outbound/drizzle-article-repository.adapter'
import { addGuest, createArticlesTestDb } from '../modules/articles/testing'
import { schedules } from '../schedules.generated'
import { user } from '../shared/auth/auth.schema'
import { getScheduler } from '../shared/scheduler/client'
import { GUEST_RETENTION_DAYS } from './purge-expired.schedule'

const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000)

it('purge-expired deletes old guests with their articles, and past usage', async () => {
  const db = await createArticlesTestDb()
  const repository = createDrizzleArticleRepository(db)
  await addGuest(db, 'old', daysAgo(GUEST_RETENTION_DAYS + 1))
  await addGuest(db, 'recent', daysAgo(GUEST_RETENTION_DAYS - 1))
  await repository.create('old', 'https://example.com/')
  await repository.create('recent', 'https://example.com/')
  const today = new Date().toISOString().slice(0, 10)
  await db.insert(dailyUsageTable).values([
    { day: '2026-01-01', subject: 'model-calls', count: 9 },
    { day: today, subject: 'model-calls', count: 1 },
  ])
  const task = schedules.find(({ name }) => name === 'purge-expired')

  await getScheduler().dispatch(task?.cron ?? '', { DB: db.$client })

  expect((await db.select().from(user).all()).map(({ id }) => id)).toEqual(['recent'])
  expect((await db.select().from(articlesTable).all()).map((row) => row.ownerId)).toEqual([
    'recent',
  ])
  expect((await db.select().from(dailyUsageTable).all()).map(({ day }) => day)).toEqual([today])
})

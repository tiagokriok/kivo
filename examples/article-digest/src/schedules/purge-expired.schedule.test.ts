import { Cron } from 'croner'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { schedules } from '../schedules.generated'
import { getScheduler } from '../shared/scheduler/client'
import { runPurgeExpired } from './purge-expired.schedule'

vi.mock('./purge-expired.schedule', () => ({
  runPurgeExpired: vi.fn(),
}))

const name = 'purge-expired'
const task = schedules.find((candidate) => candidate.name === name)

describe(name, () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('is registered and runs when its cron is dispatched', async () => {
    if (!task) throw new Error('schedule is not registered')

    await getScheduler().dispatch(task.cron, {})

    expect(runPurgeExpired).toHaveBeenCalledExactlyOnceWith({})
  })

  it('has a next run after the pinned clock', () => {
    if (!task) throw new Error('schedule is not registered')
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-31T23:59:30.000Z'))

    expect(new Cron(task.cron).nextRun(new Date())).toBeInstanceOf(Date)
  })
})

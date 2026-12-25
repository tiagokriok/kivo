import { Cron } from 'croner'
import { describe, expect, it, vi } from 'vitest'
import { schedules } from '../../schedules.generated'
import { createNativeScheduler } from './native-scheduler.adapter'

describe('native scheduler', () => {
  it('runs only the tasks registered for the cron', async () => {
    const hourly = vi.fn()
    const daily = vi.fn()
    const scheduler = createNativeScheduler([
      { name: 'hourly', cron: '0 * * * *', run: hourly },
      { name: 'daily', cron: '0 0 * * *', run: daily },
    ])

    await scheduler.dispatch('0 * * * *', { bound: true })

    expect(hourly).toHaveBeenCalledExactlyOnceWith({ bound: true })
    expect(daily).not.toHaveBeenCalled()
  })

  it('runs every task sharing a cron and ignores unknown crons', async () => {
    const first = vi.fn()
    const second = vi.fn()
    const scheduler = createNativeScheduler([
      { name: 'first', cron: '* * * * *', run: first },
      { name: 'second', cron: '* * * * *', run: second },
    ])

    await scheduler.dispatch('* * * * *', {})
    await scheduler.dispatch('5 4 * * *', {})

    expect(first).toHaveBeenCalledOnce()
    expect(second).toHaveBeenCalledOnce()
  })

  it('isolates failing tasks, logs them and rethrows after all ran', async () => {
    const logger = { error: vi.fn() }
    const healthy = vi.fn()
    const boom = new Error('boom')
    const scheduler = createNativeScheduler(
      [
        {
          name: 'sync',
          cron: '* * * * *',
          run: () => {
            throw boom
          },
        },
        {
          name: 'async',
          cron: '* * * * *',
          run: async () => {
            throw new Error('late')
          },
        },
        { name: 'healthy', cron: '* * * * *', run: healthy },
      ],
      { logger },
    )

    await expect(scheduler.dispatch('* * * * *', {})).rejects.toBeInstanceOf(AggregateError)

    expect(healthy).toHaveBeenCalledOnce()
    expect(logger.error).toHaveBeenCalledTimes(2)
    expect(logger.error).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ task: 'sync', error: boom }),
    )
  })

  it('registers unique names with crons that have a next run on a pinned clock', () => {
    const pinned = new Date('2026-01-31T23:59:30.000Z')

    expect(new Set(schedules.map((task) => task.name)).size).toBe(schedules.length)
    for (const task of schedules) {
      expect(new Cron(task.cron).nextRun(pinned), task.name).toBeInstanceOf(Date)
    }
  })
})

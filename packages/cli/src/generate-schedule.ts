import { Cron } from 'croner'
import { applyGenerated, type GenerateOptions } from './generate.js'
import { type CliIo, UsageError } from './io.js'
import type { Manifest } from './manifest.js'
import type { PlannedChange } from './plan.js'
import { toPascalCase } from './render.js'
import {
  SCHEDULES_REGISTRY_PATH,
  scheduleFilePath,
  scheduleFiles,
  schedulerHints,
  scheduleTestFilePath,
} from './scheduler-templates.js'

const WORKERS_CRON_FIELDS = 5

export function parseCron(runtime: Manifest['runtime'], expression: string | undefined): string {
  if (!expression?.trim()) throw new UsageError('missing --cron "<expression>"')
  const cron = expression.trim().split(/\s+/).join(' ')
  try {
    new Cron(cron)
  } catch (error) {
    throw new UsageError(
      `invalid cron "${cron}": ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (runtime === 'cloudflare-workers' && cron.split(' ').length !== WORKERS_CRON_FIELDS) {
    throw new UsageError(
      `invalid cron "${cron}": Cron Triggers take exactly ${WORKERS_CRON_FIELDS} fields (no seconds or nicknames)`,
    )
  }
  return cron
}

export async function generateSchedule(
  root: string,
  manifest: Manifest,
  name: string,
  expression: string | undefined,
  options: GenerateOptions,
  io: CliIo,
): Promise<{ changes: PlannedChange[]; hints: string[] }> {
  if (!manifest.capabilities.scheduler) {
    throw new UsageError('schedule requires scheduler. Run: kivo add scheduler --provider native')
  }
  const cron = parseCron(manifest.runtime, expression)
  const pascal = toPascalCase(name)
  const clash = manifest.schedules.find(
    (schedule) => schedule.name !== name && toPascalCase(schedule.name) === pascal,
  )
  if (clash) {
    throw new UsageError(`schedule "${name}" collides with "${clash.name}" (same identifier)`)
  }
  const recorded = manifest.schedules.some((schedule) => schedule.name === name)
  const next: Manifest = {
    ...manifest,
    schedules: recorded
      ? manifest.schedules.map((schedule) => (schedule.name === name ? { name, cron } : schedule))
      : [...manifest.schedules, { name, cron }],
  }
  const targets = recorded
    ? [SCHEDULES_REGISTRY_PATH]
    : [scheduleFilePath(name), scheduleTestFilePath(name), SCHEDULES_REGISTRY_PATH]
  const { changes } = await applyGenerated(
    root,
    manifest,
    next,
    targets,
    options,
    io,
    [],
    (current) =>
      current.schedules.some((schedule) => schedule.name === name) ? scheduleFiles(name) : {},
  )
  return { changes, hints: schedulerHints('', next) }
}

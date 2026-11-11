import { applyGenerated, type GenerateOptions } from './generate.js'
import { type CliIo, UsageError } from './io.js'
import type { Manifest } from './manifest.js'
import type { PlannedChange } from './plan.js'
import { JOBS_REGISTRY_PATH, jobFilePath, jobFiles, jobTestFilePath } from './queue-templates.js'
import { toPascalCase } from './render.js'

export async function generateJob(
  root: string,
  manifest: Manifest,
  job: string,
  options: GenerateOptions,
  io: CliIo,
): Promise<PlannedChange[]> {
  if (!manifest.capabilities.queue) {
    throw new UsageError('job requires queue. Run: kivo add queue --provider memory')
  }
  const pascal = toPascalCase(job)
  const clash = manifest.jobs.find(
    (existing) => existing.name !== job && toPascalCase(existing.name) === pascal,
  )
  if (clash) {
    throw new UsageError(`job "${job}" collides with "${clash.name}" (same identifier)`)
  }
  const recorded = manifest.jobs.some((existing) => existing.name === job)
  const next: Manifest = recorded
    ? manifest
    : { ...manifest, jobs: [...manifest.jobs, { name: job }] }
  const targets = [jobFilePath(job), jobTestFilePath(job), JOBS_REGISTRY_PATH]
  const { changes } = await applyGenerated(
    root,
    manifest,
    next,
    targets,
    options,
    io,
    [],
    (current) => (current.jobs.some((existing) => existing.name === job) ? jobFiles(job) : {}),
  )
  return changes
}

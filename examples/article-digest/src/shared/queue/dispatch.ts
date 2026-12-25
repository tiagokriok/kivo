import type { JobContext, JobMap } from '../ports/queue.port'

// Tells a payload that can never succeed from an error thrown inside the handler.
export class InvalidJobPayloadError extends Error {
  constructor(job: string, cause: unknown) {
    super(`invalid payload for job "${job}"`, { cause })
    this.name = 'InvalidJobPayloadError'
  }
}

const lookup = (jobs: JobMap, job: string) => {
  const definition = Object.hasOwn(jobs, job) ? jobs[job] : undefined
  if (!definition) throw new Error(`unknown job "${job}"`)
  return definition
}

export function assertJobPayload(jobs: JobMap, job: string, payload: unknown): void {
  lookup(jobs, job).schema.parse(payload)
}

export async function dispatchJob(
  jobs: JobMap,
  job: string,
  payload: unknown,
  ctx: JobContext,
): Promise<void> {
  const definition = lookup(jobs, job)
  const parsed = definition.schema.safeParse(payload)
  if (!parsed.success) throw new InvalidJobPayloadError(job, parsed.error)
  await definition.handler(parsed.data, ctx)
}

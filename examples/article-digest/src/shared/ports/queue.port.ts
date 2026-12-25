import type { z } from 'zod'

export type JobContext = {
  // Pass it to the generated clients, such as getLanguageModel(ctx.env).
  env: object
  // 1 on the first run, 2 on the first retry.
  attempt: number
  enqueue(job: string, payload: unknown): Promise<void>
}

// What a provider knows before it takes a job.
export type JobScope = Omit<JobContext, 'attempt'>

export type JobDefinition<S extends z.ZodType = z.ZodType> = {
  schema: S
  handler(payload: z.output<S>, ctx: JobContext): void | Promise<void>
}

export type JobMap = Record<string, JobDefinition>

export type Queue<J extends JobMap> = {
  enqueue<K extends keyof J & string>(job: K, payload: z.input<J[K]['schema']>): Promise<void>
}

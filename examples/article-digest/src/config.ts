import { z } from 'zod'

const blankToUndefined = (value: unknown) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value

const envSchema = z
  .object({
    APP_ENV: z.enum(['development', 'production', 'test']).default('development'),
    CORS_ORIGINS: z
      .string()
      .default('*')
      .transform((value) =>
        value
          .split(',')
          .map((origin) => origin.trim())
          .filter((origin) => origin !== ''),
      )
      .transform((origins) => (origins.length === 0 ? ['*'] : origins)),
    RATE_LIMIT_MAX: z.preprocess(blankToUndefined, z.coerce.number().int().positive().default(100)),
    RATE_LIMIT_WINDOW_MS: z.preprocess(
      blankToUndefined,
      z.coerce.number().int().positive().default(60_000),
    ),
    D1_BINDING: z.preprocess(blankToUndefined, z.string().trim().min(1).default('DB')),
    BETTER_AUTH_SECRET: z.preprocess(blankToUndefined, z.string().min(32).optional()),
    BETTER_AUTH_URL: z.preprocess(blankToUndefined, z.url().optional()),
    QUEUE_BINDING: z.preprocess(blankToUndefined, z.string().trim().min(1).default('QUEUE')),
    AI_MODEL: z.preprocess(
      blankToUndefined,
      z.string().default('@cf/meta/llama-3.3-70b-instruct-fp8-fast'),
    ),
    AI_TIMEOUT_MS: z.preprocess(
      blankToUndefined,
      z.coerce.number().int().positive().default(120_000),
    ),
    AI_MAX_TOKENS: z.preprocess(
      blankToUndefined,
      z.coerce.number().int().positive().default(2_048),
    ),
  })
  .superRefine((env, ctx) => {
    if (env.APP_ENV === 'production' && !env.BETTER_AUTH_SECRET)
      ctx.addIssue({
        code: 'custom',
        path: ['BETTER_AUTH_SECRET'],
        message: 'required in production',
      })
  })
  .transform((env) => ({
    appEnv: env.APP_ENV,
    corsOrigins: env.CORS_ORIGINS,
    rateLimitMax: env.RATE_LIMIT_MAX,
    rateLimitWindowMs: env.RATE_LIMIT_WINDOW_MS,
    d1Binding: env.D1_BINDING,
    betterAuthSecret: env.BETTER_AUTH_SECRET ?? [crypto.randomUUID(), crypto.randomUUID()].join(''),
    betterAuthUrl: env.BETTER_AUTH_URL,
    queueBinding: env.QUEUE_BINDING,
    aiModel: env.AI_MODEL,
    aiTimeoutMs: env.AI_TIMEOUT_MS,
    aiMaxTokens: env.AI_MAX_TOKENS,
  }))

export type Config = z.infer<typeof envSchema>

function parseConfig(env: object): Config {
  const parsed = envSchema.safeParse(env)
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  ${issue.path.join('.')}: ${issue.message}`)
      .join('\n')
    throw new Error(`Invalid environment:\n${issues}`)
  }
  return parsed.data
}

const cache = new WeakMap<object, Config>()

export function getConfig(env: object = {}): Config {
  const cached = cache.get(env)
  if (cached) return cached
  const config = parseConfig(env)
  cache.set(env, config)
  return config
}

import { type DrizzleD1Database, drizzle } from 'drizzle-orm/d1'
import { z } from 'zod'
import { getConfig } from '../../config'

const d1Schema = z.custom<D1Database>(
  (value) => typeof value === 'object' && value !== null && 'prepare' in value,
)

export type Db = DrizzleD1Database

export function createDb(env: object): Db {
  const { d1Binding } = getConfig(env)
  const binding = d1Schema.safeParse((env as Record<string, unknown>)[d1Binding])
  if (!binding.success) {
    throw new Error(
      `D1 binding "${d1Binding}" not found. Declare it under d1_databases in wrangler.jsonc`,
    )
  }
  return drizzle(binding.data)
}

import { dbMigrationHint, drizzleSchemaOption } from './drizzle-templates.js'
import type { Manifest } from './manifest.js'
import { LINE_WIDTH, toCamelCase } from './render.js'
import type { Names } from './render-resource.js'
import { signature } from './render-resource.js'

export const DEFAULT_POSTGRES_URL = 'postgres://postgres:postgres@localhost:5432/postgres'

export const postgresClientFile =
  () => `import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { getConfig } from '../../config'

export type Db = PgDatabase<PgQueryResultHKT>

export const db: Db = drizzle(postgres(getConfig().databaseUrl))
`

export const postgresDrizzleConfigFile = (
  manifest: Manifest,
) => `import { defineConfig } from 'drizzle-kit'

export default defineConfig({
  dialect: 'postgresql',
  schema: ${drizzleSchemaOption(manifest)},
  out: './drizzle',
  dbCredentials: {
    url: process.env.DATABASE_URL ?? '${DEFAULT_POSTGRES_URL}',
  },
})
`

export const postgresTestFile = () => `import { PGlite } from '@electric-sql/pglite'
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api'
import { drizzle } from 'drizzle-orm/pglite'

const client = await PGlite.create()

export async function createTestDb(schema: Record<string, unknown>) {
  await client.exec('drop schema public cascade; create schema public;')
  const statements = await generateMigration(generateDrizzleJson({}), generateDrizzleJson(schema))
  for (const statement of statements) await client.exec(statement)
  return drizzle(client)
}
`

export const postgresConfigSchema = () => `
    DATABASE_URL: z.preprocess(
      blankToUndefined,
      z
        .string()
        .trim()
        .refine((value) => /^postgres(ql)?:\\/\\//i.test(value), {
          message: 'must be a postgres:// or postgresql:// URL',
        })
        .optional(),
    ),`

export const postgresConfigMapping = () => `
    databaseUrl: env.DATABASE_URL ?? '${DEFAULT_POSTGRES_URL}',`

export const postgresConfigRefine = () => `
  .superRefine((env, ctx) => {
    if (env.APP_ENV === 'production' && !env.DATABASE_URL)
      ctx.addIssue({ code: 'custom', path: ['DATABASE_URL'], message: 'required in production' })
  })`

export const postgresProviderHints = () => [
  dbMigrationHint,
  'biome.json (older projects): add "!drizzle" to files.includes so generated migrations are not linted',
  'set DATABASE_URL to your Postgres connection string (required when APP_ENV=production)',
]

export function postgresSchemaFile(module: string): string {
  const head = `export const ${toCamelCase(module)}Table = pgTable(`
  const columns = ["id: text('id').primaryKey()", "name: text('name').notNull()"]
  const inline = `${head}'${module}', {`
  const table =
    inline.length <= LINE_WIDTH
      ? `${inline}\n${columns.map((column) => `  ${column},`).join('\n')}\n})`
      : `${head}\n  '${module}',\n  {\n${columns.map((column) => `    ${column},`).join('\n')}\n  },\n)`
  return `import { pgTable, text } from 'drizzle-orm/pg-core'

${table}
`
}

export function postgresAdapterFile(n: Names, crud: boolean): string {
  const e = n.entity
  const head = `import { eq } from 'drizzle-orm'
import type { Db } from '../../../../shared/db/client'
import type { ${e}Repository } from '../../domain/ports/${n.port}.port'
import { ${toCamelCase(n.module)}Table as table } from './${n.entityKebab}.schema'

${signature(`export function createDrizzle${e}Repository`, 'db: Db', `: ${e}Repository`)}
  const find = async (id: string) => {
    const [row] = await db.select().from(table).where(eq(table.id, id))
    return row
  }
  return {
    list: async () => db.select().from(table),
    getById: async (id) => find(id),`
  if (!crud) return `${head}\n  }\n}\n`
  return `${head}
    create: async (input) => {
      const values = { id: crypto.randomUUID(), ...input }
      const [row] = await db.insert(table).values(values).returning()
      return row
    },
    update: async (id, input) => {
      if (input.name === undefined) return find(id)
      const values = { name: input.name }
      const [row] = await db.update(table).set(values).where(eq(table.id, id)).returning()
      return row
    },
    remove: async (id) => {
      const rows = await db.delete(table).where(eq(table.id, id)).returning({ id: table.id })
      return rows.length > 0
    },
  }
}
`
}

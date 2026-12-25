import { drizzleSchemaOption } from './drizzle-templates.js'
import type { Manifest } from './manifest.js'
import { toCamelCase } from './render.js'
import type { Names } from './render-resource.js'
import { signature } from './render-resource.js'

export const D1_DEFAULT_BINDING = 'DB'

export const d1ClientFile = () => `import { type DrizzleD1Database, drizzle } from 'drizzle-orm/d1'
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
      \`D1 binding "\${d1Binding}" not found. Declare it under d1_databases in wrangler.jsonc\`,
    )
  }
  return drizzle(binding.data)
}
`

export const d1TestFile =
  () => `import { generateSQLiteDrizzleJson, generateSQLiteMigration } from 'drizzle-kit/api'
import { getTableName, is } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { SQLiteTable } from 'drizzle-orm/sqlite-core'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { afterAll } from 'vitest'

const BINDING = '${D1_DEFAULT_BINDING}'

let instance: Miniflare | undefined

const database = () => {
  instance ??= new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: 'export default { fetch: () => new Response("ok") }',
      d1Databases: { [BINDING]: 'test' },
    }),
  )
  return instance.getD1Database(BINDING)
}

afterAll(async () => {
  await instance?.dispose()
  instance = undefined
})

export async function createTestDb(schema: Record<string, unknown>) {
  const d1 = await database()
  for (const value of Object.values(schema)) {
    if (is(value, SQLiteTable)) await d1.exec(\`DROP TABLE IF EXISTS "\${getTableName(value)}"\`)
  }
  const statements = await generateSQLiteMigration(
    await generateSQLiteDrizzleJson({}),
    await generateSQLiteDrizzleJson(schema),
  )
  for (const statement of statements) await d1.prepare(statement).run()
  return drizzle(d1)
}
`

export const d1DrizzleConfigFile = (
  manifest: Manifest,
) => `import { defineConfig } from 'drizzle-kit'

export default defineConfig({
  dialect: 'sqlite',
  schema: ${drizzleSchemaOption(manifest)},
  out: './drizzle',
})
`

export const d1ConfigSchema = () => `
    D1_BINDING: z.preprocess(blankToUndefined, z.string().trim().min(1).default('${D1_DEFAULT_BINDING}')),`

export const d1ConfigMapping = () => `
    d1Binding: env.D1_BINDING,`

export const d1MigrationHint =
  'migrations: run drizzle-kit generate after schema changes, then wrangler d1 migrations apply <database_name> --local (or --remote). Drizzle writes to ./drizzle, which wrangler.jsonc points at with migrations_dir'

export const d1ProviderHints = () => [
  `wrangler.jsonc: add "d1_databases": [{ "binding": "${D1_DEFAULT_BINDING}", "database_name": "<database_name>", "database_id": "<database_id>", "migrations_dir": "drizzle" }], create it with: wrangler d1 create <database_name>`,
  `the binding name is read from D1_BINDING (default ${D1_DEFAULT_BINDING}); set it under "vars" in wrangler.jsonc if you use another name`,
  d1MigrationHint,
  'biome.json (older projects): add "!drizzle" to files.includes so generated migrations are not linted',
]

export function d1AdapterFile(n: Names, crud: boolean): string {
  const e = n.entity
  const head = `import { eq } from 'drizzle-orm'
import type { Db } from '../../../../shared/db/client'
import type { ${e}Repository } from '../../domain/ports/${n.port}.port'
import { ${toCamelCase(n.module)}Table as table } from './${n.entityKebab}.schema'

${signature(`export function createDrizzle${e}Repository`, 'db: Db', `: ${e}Repository`)}
  const find = (id: string) => db.select().from(table).where(eq(table.id, id)).get()
  return {
    list: async () => db.select().from(table).all(),
    getById: async (id) => find(id),`
  if (!crud) return `${head}\n  }\n}\n`
  return `${head}
    create: async (input) => {
      const values = { ...input, id: crypto.randomUUID() }
      return db.insert(table).values(values).returning().get()
    },
    update: async (id, input) => {
      if (input.name === undefined) return find(id)
      const values = { name: input.name }
      return db.update(table).set(values).where(eq(table.id, id)).returning().get()
    },
    remove: async (id) => {
      const removed = await db.delete(table).where(eq(table.id, id)).returning().all()
      return removed.length > 0
    },
  }
}
`
}

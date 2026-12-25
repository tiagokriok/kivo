import { BETTER_AUTH_SCHEMA_PATH, usesBetterAuth } from './better-auth-templates.js'
import type { Manifest } from './manifest.js'
import { LINE_WIDTH, toCamelCase } from './render.js'
import type { Names } from './render-resource.js'
import { signature } from './render-resource.js'

export const DB_CLIENT_PATH = 'src/shared/db/client.ts'
export const DRIZZLE_CONFIG_PATH = 'drizzle.config.ts'
export const DB_TEST_PATH = 'src/shared/db/test-db.ts'
export const DEFAULT_DATABASE_URL = 'file:./data.db'

const RESOURCE_SCHEMA_GLOB = './src/modules/*/adapters/outbound/*.schema.ts'

export const drizzleSchemaOption = (manifest: Manifest) =>
  usesBetterAuth(manifest)
    ? `['${RESOURCE_SCHEMA_GLOB}', './${BETTER_AUTH_SCHEMA_PATH}']`
    : `'${RESOURCE_SCHEMA_GLOB}'`

export const dbClientFile = () => `import Database from 'better-sqlite3'
import { type BetterSQLite3Database, drizzle } from 'drizzle-orm/better-sqlite3'
import { getConfig } from '../../config'

const databasePath = (url: string) => url.replace(/^file:/, '')

export type Db = BetterSQLite3Database

export const db: Db = drizzle(new Database(databasePath(getConfig().databaseUrl)))
`

export const drizzleConfigFile = (manifest: Manifest) => `import { defineConfig } from 'drizzle-kit'

export default defineConfig({
  dialect: 'sqlite',
  schema: ${drizzleSchemaOption(manifest)},
  out: './drizzle',
  dbCredentials: { url: process.env.DATABASE_URL ?? '${DEFAULT_DATABASE_URL}' },
})
`

export const dbTestFile = () => `import Database from 'better-sqlite3'
import { generateSQLiteDrizzleJson, generateSQLiteMigration } from 'drizzle-kit/api'
import { drizzle } from 'drizzle-orm/better-sqlite3'

export async function createTestDb(schema: Record<string, unknown>) {
  const sqlite = new Database(':memory:')
  const statements = await generateSQLiteMigration(
    await generateSQLiteDrizzleJson({}),
    await generateSQLiteDrizzleJson(schema),
  )
  for (const statement of statements) sqlite.exec(statement)
  return drizzle(sqlite)
}
`

export const dbConfigSchema = () => `
    DATABASE_URL: z.preprocess(
      blankToUndefined,
      z
        .string()
        .trim()
        .refine((value) => !/^(?!file:)[a-z][a-z0-9+.-]*:\\/\\//i.test(value), {
          message: 'must be a file path, file:<path> or :memory:',
        })
        .default('${DEFAULT_DATABASE_URL}'),
    ),`

export const dbConfigMapping = () => `
    databaseUrl: env.DATABASE_URL,`

export const dbRequiredHint = (runtime: Manifest['runtime']) =>
  `--adapter db requires db. Run: kivo add db --provider ${runtime === 'node' ? 'drizzle-sqlite' : 'drizzle-d1'}`

export const dbMigrationHint =
  'migrations: add package.json scripts "db:generate": "drizzle-kit generate" and "db:migrate": "drizzle-kit migrate"; run db:generate after schema changes and run db:migrate before dev'

export const dbRemoveHint = (module: string) =>
  `drizzle migrations are left behind in ./drizzle for ${module}: run drizzle-kit generate to create a drop migration, then db:migrate`

export const dbProviderHints = (packageManager: string) => [
  dbMigrationHint,
  '.gitignore (older projects): add *.db, *.db-journal, *.db-wal, *.db-shm',
  'biome.json (older projects): add "!drizzle" to files.includes so generated migrations are not linted',
  ...(packageManager === 'pnpm'
    ? [
        'better-sqlite3 is a native module and pnpm blocks its build until approved (pnpm 11 and later fail the install). After installing, run: pnpm approve-builds better-sqlite3',
      ]
    : []),
]

export function dbSchemaFile(module: string): string {
  const head = `export const ${toCamelCase(module)}Table = sqliteTable(`
  const columns = ["id: text('id').primaryKey()", "name: text('name').notNull()"]
  const inline = `${head}'${module}', {`
  const table =
    inline.length <= LINE_WIDTH
      ? `${inline}\n${columns.map((column) => `  ${column},`).join('\n')}\n})`
      : `${head}\n  '${module}',\n  {\n${columns.map((column) => `    ${column},`).join('\n')}\n  },\n)`
  return `import { sqliteTable, text } from 'drizzle-orm/sqlite-core'

${table}
`
}

export function dbAdapterFile(n: Names, crud: boolean): string {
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
    remove: async (id) => db.delete(table).where(eq(table.id, id)).run().changes > 0,
  }
}
`
}

export function dbAdapterTestFile(n: Names, crud: boolean): string {
  const e = n.entity
  const factory = `createDrizzle${e}Repository`
  const localImports = [
    { path: `./${n.adapter}.adapter`, line: `import { ${factory} } from './${n.adapter}.adapter'` },
    {
      path: `./${n.entityKebab}.schema`,
      line: `import * as schema from './${n.entityKebab}.schema'`,
    },
  ]
    .sort((left, right) => (left.path < right.path ? -1 : 1))
    .map((entry) => entry.line)
  const crudTests = crud
    ? `
  it('creates an item and reads it back', async () => {
    const repository = await createRepository()

    const created = await repository.create({ name: 'first' })

    expect(created).toEqual({ id: expect.any(String), name: 'first' })
    expect(await repository.getById(created.id)).toEqual(created)
    expect(await repository.list()).toEqual([created])
  })

  it('updates an item', async () => {
    const repository = await createRepository()
    const created = await repository.create({ name: 'first' })

    const updated = await repository.update(created.id, { name: 'renamed' })

    expect(updated).toEqual({ id: created.id, name: 'renamed' })
    expect(await repository.getById(created.id)).toEqual(updated)
  })

  it('keeps the item when updating without changes', async () => {
    const repository = await createRepository()
    const created = await repository.create({ name: 'first' })

    expect(await repository.update(created.id, {})).toEqual(created)
  })

  it('returns undefined when updating an unknown id', async () => {
    expect(await (await createRepository()).update('missing', { name: 'renamed' })).toBeUndefined()
  })

  it('removes an item', async () => {
    const repository = await createRepository()
    const created = await repository.create({ name: 'first' })

    expect(await repository.remove(created.id)).toBe(true)
    expect(await repository.getById(created.id)).toBeUndefined()
  })

  it('returns false when removing an unknown id', async () => {
    expect(await (await createRepository()).remove('missing')).toBe(false)
  })
`
    : ''
  return `import { describe, expect, it } from 'vitest'
import { createTestDb } from '../../../../shared/db/test-db'
${localImports.join('\n')}

const createRepository = async () => {
  const db = await createTestDb(schema)
  return ${factory}(db)
}

describe('${toCamelCase(n.adapter)}', () => {
  it('lists nothing when empty', async () => {
    expect(await (await createRepository()).list()).toEqual([])
  })

  it('returns undefined for an unknown id', async () => {
    expect(await (await createRepository()).getById('missing')).toBeUndefined()
  })
${crudTests}})
`
}

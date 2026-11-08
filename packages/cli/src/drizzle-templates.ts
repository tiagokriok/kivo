import { LINE_WIDTH, toCamelCase } from './render.js'
import type { Names } from './render-resource.js'
import { signature } from './render-resource.js'

export const DB_CLIENT_PATH = 'src/shared/db/client.ts'
export const DRIZZLE_CONFIG_PATH = 'drizzle.config.ts'
export const DEFAULT_DATABASE_URL = 'file:./data.db'

export const dbClientFile = () => `import Database from 'better-sqlite3'
import { type BetterSQLite3Database, drizzle } from 'drizzle-orm/better-sqlite3'
import { getConfig } from '../../config'

const databasePath = (url: string) => url.replace(/^file:/, '')

export type Db = BetterSQLite3Database

export const db: Db = drizzle(new Database(databasePath(getConfig().databaseUrl)))
`

export const drizzleConfigFile = () => `import { defineConfig } from 'drizzle-kit'

export default defineConfig({
  dialect: 'sqlite',
  schema: './src/modules/*/adapters/outbound/*.schema.ts',
  out: './drizzle',
  dbCredentials: { url: process.env.DATABASE_URL ?? '${DEFAULT_DATABASE_URL}' },
})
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

export const DB_REQUIRED_HINT =
  '--adapter db requires db. Run: kivo add db --provider drizzle-sqlite'

export const dbMigrationHints = [
  'migrations: add package.json scripts "db:generate": "drizzle-kit generate" and "db:migrate": "drizzle-kit migrate"; run db:generate after schema changes, db:migrate before starting the app',
  'biome: add "!drizzle" to files.includes in biome.json so generated migrations are not linted',
  'better-sqlite3 is a native module: allow its install script (pnpm approve-builds)',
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
      const values = { id: crypto.randomUUID(), ...input }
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
  const crudTests = crud
    ? `
  it('creates an item and reads it back', async () => {
    const repository = createRepository()

    const created = await repository.create({ name: 'first' })

    expect(created).toEqual({ id: expect.any(String), name: 'first' })
    expect(await repository.getById(created.id)).toEqual(created)
    expect(await repository.list()).toEqual([created])
  })

  it('updates an item', async () => {
    const repository = createRepository()
    const created = await repository.create({ name: 'first' })

    const updated = await repository.update(created.id, { name: 'renamed' })

    expect(updated).toEqual({ id: created.id, name: 'renamed' })
    expect(await repository.getById(created.id)).toEqual(updated)
  })

  it('keeps the item when updating without changes', async () => {
    const repository = createRepository()
    const created = await repository.create({ name: 'first' })

    expect(await repository.update(created.id, {})).toEqual(created)
  })

  it('returns undefined when updating an unknown id', async () => {
    expect(await createRepository().update('missing', { name: 'renamed' })).toBeUndefined()
  })

  it('removes an item', async () => {
    const repository = createRepository()
    const created = await repository.create({ name: 'first' })

    expect(await repository.remove(created.id)).toBe(true)
    expect(await repository.getById(created.id)).toBeUndefined()
  })

  it('returns false when removing an unknown id', async () => {
    expect(await createRepository().remove('missing')).toBe(false)
  })
`
    : ''
  return `import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { migrate } from 'drizzle-orm/better-sqlite3/migrator'
import { describe, expect, it } from 'vitest'
import { ${factory} } from './${n.adapter}.adapter'

const createRepository = () => {
  const db = drizzle(new Database(':memory:'))
  migrate(db, { migrationsFolder: 'drizzle' })
  return ${factory}(db)
}

describe('${toCamelCase(n.adapter)}', () => {
  it('lists nothing when empty', async () => {
    expect(await createRepository().list()).toEqual([])
  })

  it('returns undefined for an unknown id', async () => {
    expect(await createRepository().getById('missing')).toBeUndefined()
  })
${crudTests}})
`
}

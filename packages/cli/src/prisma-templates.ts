import { betterAuthPrismaModels, usesBetterAuth } from './better-auth-templates.js'
import { DEFAULT_DATABASE_URL } from './drizzle-templates.js'
import type { Manifest } from './manifest.js'
import { toCamelCase, toPascalCase } from './render.js'
import type { Names } from './render-resource.js'
import { signature } from './render-resource.js'

export const PRISMA_SCHEMA_PATH = 'prisma/schema.prisma'
export const PRISMA_CONFIG_PATH = 'prisma.config.ts'
export const PRISMA_GENERATED_DIR = 'src/shared/db/generated'

export const prismaClientFile =
  () => `import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3'
import { getConfig } from '../../config'
import { PrismaClient } from './generated/prisma/client'

const sqliteUrl = (url: string) => (url.startsWith('file:') ? url : \`file:\${url}\`)

export type Db = PrismaClient

export const db: Db = new PrismaClient({
  adapter: new PrismaBetterSqlite3({ url: sqliteUrl(getConfig().databaseUrl) }),
})
`

export const prismaConfigFile = () => `import { defineConfig } from 'prisma/config'

const url = process.env.DATABASE_URL ?? '${DEFAULT_DATABASE_URL}'

export default defineConfig({
  schema: '${PRISMA_SCHEMA_PATH}',
  datasource: { url: url.startsWith('file:') ? url : \`file:\${url}\` },
})
`

export const prismaTestFile = () => `import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3'
import { PrismaClient } from './generated/prisma/client'

const run = promisify(execFile)

const diffArgs = [
  'prisma',
  'migrate',
  'diff',
  '--from-empty',
  '--to-schema',
  '${PRISMA_SCHEMA_PATH}',
  '--script',
]

let statements: Promise<string[]> | undefined

const loadStatements = () =>
  (statements ??= run('npx', diffArgs, {
    env: { ...process.env, PRISMA_HIDE_UPDATE_MESSAGE: '1' },
  }).then(({ stdout }) => stdout.split(';').filter((statement) => statement.trim() !== '')))

export async function createTestDb() {
  const db = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: ':memory:' }) })
  for (const statement of await loadStatements()) await db.$executeRawUnsafe(statement)
  return db
}
`

export function prismaSchemaFile(manifest: Manifest): string {
  const models = Object.entries(manifest.modules)
    .filter(([, entry]) => entry.resource?.adapter === 'db')
    .map(
      ([module]) => `
model ${toPascalCase(module)} {
  id   String @id
  name String

  @@map("${module}")
}
`,
    )
  return `generator client {
  provider = "prisma-client"
  output   = "../${PRISMA_GENERATED_DIR}/prisma"
}

datasource db {
  provider = "sqlite"
}
${models.join('')}${usesBetterAuth(manifest) ? betterAuthPrismaModels : ''}`
}

const lowerFirst = (value: string) => value.charAt(0).toLowerCase() + value.slice(1)

export function prismaAdapterFile(n: Names, crud: boolean): string {
  const e = n.entity
  const head = `import type { Db } from '../../../../shared/db/client'
import type { ${e}Repository } from '../../domain/ports/${n.port}.port'

${signature(`export function createPrisma${e}Repository`, 'db: Db', `: ${e}Repository`)}
  const model = db.${lowerFirst(toPascalCase(n.module))}
  const find = async (id: string) => (await model.findUnique({ where: { id } })) ?? undefined
  return {
    list: async () => model.findMany(),
    getById: find,`
  if (!crud) return `${head}\n  }\n}\n`
  return `${head}
    create: async (input) => model.create({ data: { ...input, id: crypto.randomUUID() } }),
    update: async (id, input) => {
      if (input.name === undefined) return find(id)
      const { count } = await model.updateMany({ where: { id }, data: { name: input.name } })
      return count > 0 ? find(id) : undefined
    },
    remove: async (id) => (await model.deleteMany({ where: { id } })).count > 0,
  }
}
`
}

export const prismaMigrationHint =
  'migrations: add package.json scripts "db:generate": "prisma generate" and "db:migrate": "prisma migrate dev"; run db:generate after install and after schema changes (typecheck and tests need the generated client), run db:migrate before dev; use prisma migrate deploy in production'

export const prismaRemoveHint = (module: string) =>
  `prisma migrations are left behind in ./prisma/migrations for ${module}: run prisma migrate dev to create a drop migration`

export const prismaProviderHints = (packageManager: string) => [
  prismaMigrationHint,
  '.gitignore (add): src/shared/db/generated, *.db, *.db-journal, *.db-wal, *.db-shm',
  'biome.json (add): "!src/shared/db/generated" to files.includes so the generated client is not linted',
  ...(packageManager === 'pnpm'
    ? [
        'prisma and better-sqlite3 run install scripts, which pnpm blocks until approved (pnpm 11 and later fail the install). After installing, run: pnpm approve-builds better-sqlite3 prisma @prisma/engines',
      ]
    : []),
]

export function prismaAdapterTestFile(n: Names, crud: boolean): string {
  const e = n.entity
  const factory = `createPrisma${e}Repository`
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
import { ${factory} } from './${n.adapter}.adapter'

const createRepository = async () => {
  const db = await createTestDb()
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

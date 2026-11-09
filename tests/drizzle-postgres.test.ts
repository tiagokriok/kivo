import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const makeTempDir = useTempDirs()

async function makeProject(runtime: 'node' | 'cloudflare-workers' = 'node') {
  const cwd = await makeTempDir()
  await runCli(
    ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', '--runtime', runtime],
    { cwd },
  )
  return join(cwd, 'my-api')
}

const kivo = (root: string, ...args: string[]) => runCli(['kivo', ...args], { cwd: root })
const read = (root: string, path: string) => readFile(join(root, path), 'utf8')
const readManifest = async (root: string) => JSON.parse(await read(root, '.kivo/manifest.json'))

async function withPostgres() {
  const root = await makeProject()
  await kivo(root, 'add', 'config', '--provider', 'zod')
  const added = await kivo(root, 'add', 'db', '--provider', 'drizzle-postgres')
  expect(added.code, added.stderr).toBe(0)
  return root
}

const dbAdapter = 'src/modules/products/adapters/outbound/drizzle-product-repository.adapter.ts'
const dbAdapterTest =
  'src/modules/products/adapters/outbound/drizzle-product-repository.adapter.test.ts'
const schemaFile = 'src/modules/products/adapters/outbound/product.schema.ts'

describe('kivo add db --provider drizzle-postgres', () => {
  it('requires config', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'add', 'db', '--provider', 'drizzle-postgres')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('db requires config. Run: kivo add config --provider zod')
  })

  it('is not offered on cloudflare-workers', async () => {
    const root = await makeProject('cloudflare-workers')
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'db', '--provider', 'drizzle-postgres')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('not supported on runtime cloudflare-workers')
  })

  it('generates the client, drizzle config, PGlite test db and DATABASE_URL, with hints', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'db', '--provider', 'drizzle-postgres')

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('added db (drizzle-postgres)')
    expect(result.stdout).toMatch(/install: npm add drizzle-orm@\S+ postgres@\S+/)
    expect(result.stdout).toMatch(/install: npm add -D drizzle-kit@\S+ @electric-sql\/pglite@\S+/)
    expect(result.stdout).toContain('drizzle-kit generate')
    expect(result.stdout).toContain('drizzle-kit migrate')
    expect(result.stdout).toContain('"!drizzle"')
    expect(result.stdout).not.toContain('onlyBuiltDependencies')
    const client = await read(root, 'src/shared/db/client.ts')
    expect(client).toContain("from 'drizzle-orm/postgres-js'")
    expect(client).toContain('getConfig().databaseUrl')
    expect(await read(root, 'drizzle.config.ts')).toContain("dialect: 'postgresql'")
    const testDb = await read(root, 'src/shared/db/test-db.ts')
    expect(testDb).toContain("from 'drizzle-orm/pglite'")
    expect(testDb).toContain('generateMigration')
    const config = await read(root, 'src/config.ts')
    expect(config).toContain('DATABASE_URL')
    expect(config).toContain('required in production')
    expect(config).toContain('databaseUrl: env.DATABASE_URL ??')
    expect((await readManifest(root)).capabilities.db).toEqual({ provider: 'drizzle-postgres' })
  })

  it('rerunning is a no-op', async () => {
    const root = await withPostgres()

    const again = await kivo(root, 'add', 'db', '--provider', 'drizzle-postgres')

    expect(again.code, again.stderr).toBe(0)
    expect(again.stdout).toContain('db is already installed with drizzle-postgres')
  })

  it('swaps drizzle-sqlite to drizzle-postgres', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')
    await kivo(root, 'add', 'db', '--provider', 'drizzle-sqlite')

    const swapped = await kivo(root, 'add', 'db', '--provider', 'drizzle-postgres')

    expect(swapped.code, swapped.stderr).toBe(0)
    expect(swapped.stdout).toContain('swapped db from drizzle-sqlite to drizzle-postgres')
    expect(await read(root, 'src/shared/db/client.ts')).toContain('drizzle-orm/postgres-js')
    expect(await read(root, 'drizzle.config.ts')).toContain("dialect: 'postgresql'")
    expect((await readManifest(root)).capabilities.db).toEqual({ provider: 'drizzle-postgres' })
  })
})

describe('kivo g resource --adapter db with drizzle-postgres', () => {
  it('generates a pg table, adapter and PGlite-backed test', async () => {
    const root = await withPostgres()

    const result = await kivo(
      root,
      'g',
      'resource',
      'products',
      '--entity',
      'product',
      '--crud',
      '--adapter',
      'db',
    )

    expect(result.code, result.stderr).toBe(0)
    const schema = await read(root, schemaFile)
    expect(schema).toContain("pgTable('products'")
    expect(schema).toContain("from 'drizzle-orm/pg-core'")
    const adapter = await read(root, dbAdapter)
    expect(adapter).toContain('createDrizzleProductRepository(db: Db)')
    expect(adapter).toContain('.returning(')
    expect(adapter).not.toContain('.get()')
    expect(adapter).not.toContain('.run()')
    expect(await read(root, dbAdapterTest)).toContain('createTestDb(schema)')
    expect(result.stdout).toContain('drizzle-kit generate')
  })

  it('generates a read-only adapter without --crud', async () => {
    const root = await withPostgres()

    await kivo(root, 'g', 'resource', 'products', '--entity', 'product', '--adapter', 'db')

    const adapter = await read(root, dbAdapter)
    expect(adapter).toContain('getById:')
    expect(adapter).not.toContain('remove:')
  })
})

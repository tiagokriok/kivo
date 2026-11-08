import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { manifestSchema } from '../packages/cli/src/manifest.js'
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
const exists = (root: string, path: string) =>
  read(root, path).then(
    () => true,
    () => false,
  )

async function withDb() {
  const root = await makeProject()
  await kivo(root, 'add', 'config', '--provider', 'zod')
  const added = await kivo(root, 'add', 'db', '--provider', 'drizzle-sqlite')
  expect(added.code, added.stderr).toBe(0)
  return root
}

const memoryAdapter =
  'src/modules/products/adapters/outbound/in-memory-product-repository.adapter.ts'
const dbAdapter = 'src/modules/products/adapters/outbound/drizzle-product-repository.adapter.ts'
const dbAdapterTest =
  'src/modules/products/adapters/outbound/drizzle-product-repository.adapter.test.ts'
const schemaFile = 'src/modules/products/adapters/outbound/product.schema.ts'

describe('kivo add db', () => {
  it('requires config', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'add', 'db', '--provider', 'drizzle-sqlite')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('db requires config. Run: kivo add config --provider zod')
  })

  it('is not offered on cloudflare-workers', async () => {
    const root = await makeProject('cloudflare-workers')
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'db', '--provider', 'drizzle-sqlite')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('not supported on runtime cloudflare-workers')
  })

  it('generates the client, drizzle config and DATABASE_URL, with install and migration hints', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'db', '--provider', 'drizzle-sqlite')

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('added db (drizzle-sqlite)')
    expect(result.stdout).toMatch(/install: npm add drizzle-orm@\S+ better-sqlite3@\S+/)
    expect(result.stdout).toMatch(/install: npm add -D drizzle-kit@\S+ @types\/better-sqlite3@\S+/)
    expect(result.stdout).toContain('drizzle-kit generate')
    expect(result.stdout).toContain('drizzle-kit migrate')
    expect(result.stdout).toContain('run db:migrate before dev')
    expect(result.stdout).toContain('*.db-journal')
    expect(result.stdout).toContain('"!drizzle"')
    expect(result.stdout).not.toContain('onlyBuiltDependencies')
    const client = await read(root, 'src/shared/db/client.ts')
    expect(client).toContain("from 'better-sqlite3'")
    expect(client).toContain('getConfig().databaseUrl')
    expect(await read(root, 'drizzle.config.ts')).toContain("dialect: 'sqlite'")
    const config = await read(root, 'src/config.ts')
    expect(config).toContain('DATABASE_URL')
    expect(config).toContain('databaseUrl: env.DATABASE_URL')
    expect((await readManifest(root)).capabilities.db).toEqual({ provider: 'drizzle-sqlite' })
  })

  it('hints the pnpm native build allowlist only under pnpm', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')
    await writeFile(join(root, 'pnpm-lock.yaml'), '')

    const result = await kivo(root, 'add', 'db', '--provider', 'drizzle-sqlite')

    expect(result.stdout).toContain('"pnpm": { "onlyBuiltDependencies": ["better-sqlite3"] }')
  })

  it('keeps config free of DATABASE_URL without db', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')

    expect(await read(root, 'src/config.ts')).not.toContain('DATABASE_URL')
  })
})

describe('kivo g resource --adapter', () => {
  it('exits 2 with a hint when db is not installed', async () => {
    const root = await makeProject()

    const result = await kivo(
      root,
      'g',
      'resource',
      'products',
      '--entity',
      'product',
      '--adapter',
      'db',
    )

    expect(result.code).toBe(2)
    expect(result.stderr).toContain(
      '--adapter db requires db. Run: kivo add db --provider drizzle-sqlite',
    )
    expect(await exists(root, schemaFile)).toBe(false)
  })

  it('rejects an unknown adapter', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'g', 'resource', 'products', '--adapter', 'redis')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('invalid adapter "redis" (expected: memory, db)')
  })

  it('rejects --adapter outside resource', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'g', 'module', 'orders', '--adapter', 'db')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('--adapter is only valid for resource')
  })

  it('generates the table, the drizzle adapter, its test and wires the module', async () => {
    const root = await withDb()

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
    expect(await exists(root, memoryAdapter)).toBe(false)
    expect(await read(root, schemaFile)).toContain("sqliteTable('products'")
    const adapter = await read(root, dbAdapter)
    expect(adapter).toContain('createDrizzleProductRepository(db: Db)')
    expect(adapter).toContain('remove:')
    const adapterTest = await read(root, dbAdapterTest)
    expect(adapterTest).toContain('createTestDb(schema)')
    expect(adapterTest).not.toContain('migrationsFolder')
    expect(await read(root, 'src/shared/db/test-db.ts')).toContain('generateSQLiteMigration')
    const module = await read(root, 'src/modules/products/products.module.ts')
    expect(module).toContain("import { db } from '../../shared/db/client'")
    expect(module).toContain('createDrizzleProductRepository(db)')
    expect(result.stdout).toContain('drizzle-kit generate')
    const manifest = await readManifest(root)
    expect(manifest.modules.products.resource.adapter).toBe('db')
    expect(manifest.modules.products.adapters).toEqual([
      { name: 'drizzle-product-repository', port: 'product-repository' },
    ])
  })

  it('generates a read-only db adapter without --crud', async () => {
    const root = await withDb()

    const result = await kivo(
      root,
      'g',
      'resource',
      'products',
      '--entity',
      'product',
      '--adapter',
      'db',
    )

    expect(result.code, result.stderr).toBe(0)
    const adapter = await read(root, dbAdapter)
    expect(adapter).toContain('getById:')
    expect(adapter).not.toContain('remove:')
  })

  it('omits the adapter test with --no-tests', async () => {
    const root = await withDb()

    await kivo(
      root,
      'g',
      'resource',
      'products',
      '--entity',
      'product',
      '--adapter',
      'db',
      '--no-tests',
    )

    expect(await exists(root, dbAdapter)).toBe(true)
    expect(await exists(root, dbAdapterTest)).toBe(false)
  })

  it('swaps memory to db and back through the plan', async () => {
    const root = await withDb()
    await kivo(root, 'g', 'resource', 'products', '--entity', 'product', '--crud')
    expect(await exists(root, memoryAdapter)).toBe(true)

    const toDb = await kivo(root, 'g', 'resource', 'products', '--adapter', 'db')

    expect(toDb.code, toDb.stderr).toBe(0)
    expect(toDb.stdout).toContain(`delete ${memoryAdapter}`)
    expect(await exists(root, memoryAdapter)).toBe(false)
    expect(await exists(root, dbAdapter)).toBe(true)
    expect((await readManifest(root)).modules.products.resource.crud).toBe(true)

    const toMemory = await kivo(root, 'g', 'resource', 'products', '--adapter', 'memory')

    expect(toMemory.code, toMemory.stderr).toBe(0)
    expect(await exists(root, memoryAdapter)).toBe(true)
    expect(await exists(root, dbAdapter)).toBe(false)
    expect(await exists(root, dbAdapterTest)).toBe(false)
    expect(await read(root, 'src/modules/products/products.module.ts')).not.toContain('shared/db')
  })

  it('keeps the adapter when re-running without --adapter', async () => {
    const root = await withDb()
    await kivo(root, 'g', 'resource', 'products', '--entity', 'product', '--adapter', 'db')

    const again = await kivo(root, 'g', 'resource', 'products', '--crud')

    expect(again.code, again.stderr).toBe(0)
    expect((await readManifest(root)).modules.products.resource.adapter).toBe('db')
  })

  it('conflicts when the memory adapter was edited', async () => {
    const root = await withDb()
    await kivo(root, 'g', 'resource', 'products', '--entity', 'product', '--crud')
    await writeFile(join(root, memoryAdapter), `${await read(root, memoryAdapter)}// edited\n`)

    const result = await kivo(root, 'g', 'resource', 'products', '--adapter', 'db')

    expect(result.code).toBe(3)
    expect(await exists(root, dbAdapter)).toBe(false)
    expect((await readManifest(root)).modules.products.resource.adapter).toBe('memory')
  })
})

describe('starter files', () => {
  it('ignore database files and migrations in node projects', async () => {
    const root = await makeProject()

    const ignore = await read(root, '.gitignore')
    for (const pattern of ['*.db', '*.db-journal', '*.db-wal', '*.db-shm']) {
      expect(ignore).toContain(pattern)
    }
  })

  it.each(['node', 'cloudflare-workers'] as const)(
    'exclude drizzle from biome on %s',
    async (runtime) => {
      const root = await makeProject(runtime)

      expect(JSON.parse(await read(root, 'biome.json')).files.includes).toContain('!drizzle')
    },
  )
})

describe('kivo remove module with db', () => {
  it('hints that drizzle migrations are left behind', async () => {
    const root = await withDb()
    await kivo(root, 'g', 'resource', 'products', '--entity', 'product', '--adapter', 'db')

    const result = await kivo(root, 'remove', 'module', 'products')

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('drizzle migrations are left behind')
  })

  it('stays quiet for memory resources', async () => {
    const root = await withDb()
    await kivo(root, 'g', 'resource', 'products', '--entity', 'product')

    const result = await kivo(root, 'remove', 'module', 'products')

    expect(result.stdout).not.toContain('drizzle')
  })
})

describe('kivo set runtime with db', () => {
  it('blocks when the provider has no alternative on the target runtime', async () => {
    const root = await withDb()

    const result = await kivo(root, 'set', 'runtime', 'cloudflare-workers')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain(
      'db provider "drizzle-sqlite" does not support cloudflare-workers',
    )
    expect((await readManifest(root)).runtime).toBe('node')
  })

  it('goes ahead with --force and keeps the warning', async () => {
    const root = await withDb()

    const result = await kivo(root, 'set', 'runtime', 'cloudflare-workers', '--force', '--yes')

    expect(result.code, result.stderr).toBe(0)
    expect(result.stderr).toContain(
      'warning: db provider "drizzle-sqlite" does not support cloudflare-workers',
    )
    expect((await readManifest(root)).runtime).toBe('cloudflare-workers')
  })
})

describe('manifest', () => {
  it('accepts a resource whose stored keys are in another order', async () => {
    const root = await withDb()
    await kivo(root, 'g', 'resource', 'products', '--entity', 'product', '--crud')
    const manifest = await readManifest(root)
    const { entity, validation, tests, crud, adapter } = manifest.modules.products.resource
    manifest.modules.products.resource = { adapter, crud, tests, validation, entity }
    await writeFile(join(root, '.kivo/manifest.json'), JSON.stringify(manifest, null, 2))

    const again = await kivo(root, 'g', 'resource', 'products', '--entity', 'product', '--crud')

    expect(again.code, again.stderr).toBe(0)
  })

  it('parses v0.2 resources as adapter memory', () => {
    const manifest = manifestSchema.parse({
      version: 1,
      runtime: 'node',
      validation: 'zod',
      modules: {
        products: {
          entity: 'Product',
          controllers: ['products'],
          useCases: [],
          ports: [],
          adapters: [],
          resource: { entity: 'Product', validation: 'zod', tests: true, crud: false },
        },
      },
      files: {},
    })

    expect(manifest.modules.products?.resource?.adapter).toBe('memory')
  })
})

import { execFile, spawnSync } from 'node:child_process'
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import type { Manifest } from '../packages/cli/src/manifest.js'
import { addResource, renderManifestFiles } from '../packages/cli/src/render.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const run = promisify(execFile)
const makeTempDir = useTempDirs()
const biome = join(import.meta.dirname, '../node_modules/.bin/biome')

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

async function withPrisma() {
  const root = await makeProject()
  await kivo(root, 'add', 'config', '--provider', 'zod')
  const added = await kivo(root, 'add', 'db', '--provider', 'prisma')
  expect(added.code, added.stderr).toBe(0)
  return root
}

const resource = (root: string, name: string, ...extra: string[]) =>
  kivo(root, 'g', 'resource', name, '--crud', '--adapter', 'db', ...extra)

const outbound = 'src/modules/products/adapters/outbound'
const adapterPath = `${outbound}/prisma-product-repository.adapter.ts`
const adapterTestPath = `${outbound}/prisma-product-repository.adapter.test.ts`

describe('kivo add db --provider prisma', () => {
  it('requires config', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'add', 'db', '--provider', 'prisma')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('db requires config. Run: kivo add config --provider zod')
  })

  it('is not offered on cloudflare-workers', async () => {
    const root = await makeProject('cloudflare-workers')
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'db', '--provider', 'prisma')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('not supported on runtime cloudflare-workers')
  })

  it('generates schema, config, client, test helper and DATABASE_URL with install and generate hints', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'db', '--provider', 'prisma')

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('added db (prisma)')
    expect(result.stdout).toMatch(
      /install: npm add @prisma\/client@\S+ @prisma\/adapter-better-sqlite3@\S+/,
    )
    expect(result.stdout).toMatch(/install: npm add -D prisma@\S+/)
    expect(result.stdout).toContain('"db:generate": "prisma generate"')
    expect(result.stdout).toContain('"db:migrate": "prisma migrate dev"')
    expect(result.stdout).toContain('prisma migrate deploy')
    expect(result.stdout).toContain('src/shared/db/generated')
    expect(result.stdout).not.toContain('approve-builds')
    const schema = await read(root, 'prisma/schema.prisma')
    expect(schema).toContain('provider = "prisma-client"')
    expect(schema).toContain('output   = "../src/shared/db/generated/prisma"')
    expect(schema).toContain('provider = "sqlite"')
    expect(schema).not.toContain('model ')
    expect(await read(root, 'prisma.config.ts')).toContain('DATABASE_URL')
    const client = await read(root, 'src/shared/db/client.ts')
    expect(client).toContain("from '@prisma/adapter-better-sqlite3'")
    expect(client).toContain('getConfig().databaseUrl')
    expect(await read(root, 'src/shared/db/test-db.ts')).toContain('prisma')
    const config = await read(root, 'src/config.ts')
    expect(config).toContain('DATABASE_URL')
    expect(config).toContain('databaseUrl: env.DATABASE_URL')
    expect((await readManifest(root)).capabilities.db).toEqual({ provider: 'prisma' })
  })

  it('hints the pnpm native build allowlist only under pnpm', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')
    await writeFile(join(root, 'pnpm-lock.yaml'), '')

    const result = await kivo(root, 'add', 'db', '--provider', 'prisma')

    expect(result.stdout).toContain('pnpm approve-builds better-sqlite3 prisma @prisma/engines')
  })

  it('is a no-op when rerun', async () => {
    const root = await withPrisma()

    const again = await kivo(root, 'add', 'db', '--provider', 'prisma')

    expect(again.code, again.stderr).toBe(0)
    expect(again.stdout).toContain('db is already installed with prisma')
  })

  it('swaps from drizzle-sqlite when no resource uses the db adapter', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')
    await kivo(root, 'add', 'db', '--provider', 'drizzle-sqlite')

    const swapped = await kivo(root, 'add', 'db', '--provider', 'prisma')

    expect(swapped.code, swapped.stderr).toBe(0)
    expect(swapped.stdout).toContain('swapped db from drizzle-sqlite to prisma')
    expect(await exists(root, 'drizzle.config.ts')).toBe(false)
    expect(await exists(root, 'prisma/schema.prisma')).toBe(true)
    expect(await read(root, 'src/shared/db/client.ts')).toContain('PrismaClient')
  })

  it('swaps from drizzle-sqlite after a db resource, re-rendering adapter, schema and wiring', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')
    await kivo(root, 'add', 'db', '--provider', 'drizzle-sqlite')
    await resource(root, 'products', '--entity', 'product')
    const drizzleAdapter = `${outbound}/drizzle-product-repository.adapter.ts`
    expect(await exists(root, drizzleAdapter)).toBe(true)

    const swapped = await kivo(root, 'add', 'db', '--provider', 'prisma')

    expect(swapped.code, swapped.stderr).toBe(0)
    expect(await exists(root, drizzleAdapter)).toBe(false)
    expect(await exists(root, `${outbound}/product.schema.ts`)).toBe(false)
    expect(await exists(root, adapterPath)).toBe(true)
    expect(await exists(root, adapterTestPath)).toBe(true)
    expect(await read(root, 'prisma/schema.prisma')).toContain('model Products {')
    expect(await read(root, 'src/modules/products/products.module.ts')).toContain(
      'createPrismaProductRepository(db)',
    )
    expect((await readManifest(root)).modules.products.adapters).toEqual([
      { name: 'prisma-product-repository', port: 'product-repository' },
    ])
  })

  it('swaps drizzle-sqlite to drizzle-postgres after a db resource, re-rendering the adapter', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')
    await kivo(root, 'add', 'db', '--provider', 'drizzle-sqlite')
    await resource(root, 'products', '--entity', 'product')
    const drizzleAdapter = `${outbound}/drizzle-product-repository.adapter.ts`
    expect(await read(root, `${outbound}/product.schema.ts`)).toContain('sqliteTable')

    const swapped = await kivo(root, 'add', 'db', '--provider', 'drizzle-postgres')

    expect(swapped.code, swapped.stderr).toBe(0)
    expect(await read(root, `${outbound}/product.schema.ts`)).toContain('pgTable')
    expect(await exists(root, drizzleAdapter)).toBe(true)
    expect(await read(root, 'src/shared/db/client.ts')).toContain('postgres')
  })

  it('warns on set runtime cloudflare-workers and suggests drizzle-d1', async () => {
    const root = await withPrisma()

    const result = await kivo(root, 'set', 'runtime', 'cloudflare-workers')

    expect(result.code, result.stderr).toBe(0)
    expect(result.stderr).toContain('db provider "prisma" does not support cloudflare-workers')
    expect(result.stderr).toContain('drizzle-d1')
  })
})

describe('kivo add db --provider prisma with a formatter installed', () => {
  it('leaves schema.prisma alone, biome and prettier exit non-zero on it', async () => {
    const root = await makeProject('node')
    await mkdir(join(root, 'node_modules/.bin'), { recursive: true })
    await symlink(biome, join(root, 'node_modules/.bin/biome'))
    const exec = (cmd: string, args: string[], cwd: string, input?: string) => {
      const result = spawnSync(cmd, args, { cwd, input, encoding: 'utf8' })
      return { code: result.status ?? 1, stdout: result.stdout }
    }
    const kivoWithBiome = (...args: string[]) => runCli(['kivo', ...args], { cwd: root, exec })
    await kivoWithBiome('add', 'config', '--provider', 'zod')

    const added = await kivoWithBiome('add', 'db', '--provider', 'prisma')

    expect(added.code, added.stderr).toBe(0)
    expect(await readFile(join(root, 'prisma/schema.prisma'), 'utf8')).toContain('datasource db')
  })
})

describe('kivo g resource --adapter db with prisma', () => {
  it('generates the prisma adapter, its test, the model and wires the module', async () => {
    const root = await withPrisma()

    const result = await resource(root, 'products', '--entity', 'product')

    expect(result.code, result.stderr).toBe(0)
    expect(await exists(root, `${outbound}/product.schema.ts`)).toBe(false)
    expect(await exists(root, `${outbound}/in-memory-product-repository.adapter.ts`)).toBe(false)
    const adapter = await read(root, adapterPath)
    expect(adapter).toContain('createPrismaProductRepository(db: Db)')
    expect(adapter).toContain('db.products')
    expect(adapter).toContain('remove:')
    expect(await read(root, adapterTestPath)).toContain('createTestDb()')
    const schema = await read(root, 'prisma/schema.prisma')
    expect(schema).toContain('model Products {')
    expect(schema).toContain('@@map("products")')
    const module = await read(root, 'src/modules/products/products.module.ts')
    expect(module).toContain("import { db } from '../../shared/db/client'")
    expect(module).toContain('createPrismaProductRepository(db)')
    expect(result.stdout).toContain('prisma migrate dev')
    const manifest = await readManifest(root)
    expect(manifest.modules.products.adapters).toEqual([
      { name: 'prisma-product-repository', port: 'product-repository' },
    ])
  })

  it('adds a model per db resource and drops it when the module is removed', async () => {
    const root = await withPrisma()
    await resource(root, 'products', '--entity', 'product')
    await resource(root, 'order-items', '--entity', 'order-item')

    const both = await read(root, 'prisma/schema.prisma')
    expect(both).toContain('model Products {')
    expect(both).toContain('model OrderItems {')
    expect(both).toContain('@@map("order-items")')
    expect(
      await read(
        root,
        'src/modules/order-items/adapters/outbound/prisma-order-item-repository.adapter.ts',
      ),
    ).toContain('db.orderItem')

    const removed = await kivo(root, 'remove', 'module', 'order-items')

    expect(removed.code, removed.stderr).toBe(0)
    const left = await read(root, 'prisma/schema.prisma')
    expect(left).toContain('model Products {')
    expect(left).not.toContain('OrderItems')
    expect(removed.stdout).toContain('prisma migrate dev')
  })

  it('keeps memory resources out of the schema', async () => {
    const root = await withPrisma()
    await kivo(root, 'g', 'resource', 'products', '--crud')

    expect(await read(root, 'prisma/schema.prisma')).not.toContain('model ')
  })

  it('conflicts instead of overwriting an edited schema', async () => {
    const root = await withPrisma()
    await resource(root, 'products', '--entity', 'product')
    const path = join(root, 'prisma/schema.prisma')
    await writeFile(path, `${await read(root, 'prisma/schema.prisma')}\n// mine\n`)

    const result = await resource(root, 'orders', '--entity', 'order')

    expect(result.code).toBe(3)
    expect(await read(root, 'prisma/schema.prisma')).toContain('// mine')
  })
})

describe('prisma templates', () => {
  const long = (letter: string, size: number) => letter.repeat(size)
  const cases: [string, string][] = [
    ['products', 'Product'],
    ['order-items', 'OrderItem'],
    ['a', 'A'],
    [long('a', 40), `A${long('a', 39)}`],
    [`${long('a', 20)}-${long('b', 19)}`, `A${long('a', 19)}B${long('b', 18)}`],
    ['products', `P${long('r', 39)}`],
  ]

  const manifestWith = (name: string, entity: string, crud: boolean): Manifest => {
    const base: Manifest = {
      version: 1,
      runtime: 'node',
      validation: 'zod',
      modules: {},
      capabilities: { config: { provider: 'zod' }, db: { provider: 'prisma' } },
      files: {},
      jobs: [],
      schedules: [],
      listeners: [],
      httpClients: [],
      websockets: [],
      mcpTools: [],
    }
    return addResource(base, name, {
      entity,
      validation: 'zod',
      tests: true,
      crud,
      adapter: 'db',
      protected: false,
    })
  }

  for (const crud of [false, true]) {
    it.each(cases)(`pass biome check (crud ${crud}): %s / %s`, async (name, entity) => {
      const dir = await makeTempDir()
      await writeFile(
        join(dir, 'biome.json'),
        JSON.stringify({
          formatter: { indentStyle: 'space', indentWidth: 2, lineWidth: 100 },
          javascript: { formatter: { quoteStyle: 'single', semicolons: 'asNeeded' } },
          linter: { enabled: true, rules: { preset: 'recommended' } },
          assist: { actions: { source: { organizeImports: 'on' } } },
        }),
      )
      const files = renderManifestFiles(manifestWith(name, entity, crud))
      const wanted = Object.entries(files).filter(
        ([path]) =>
          path.startsWith(`src/modules/${name}/`) ||
          path === 'src/shared/db/client.ts' ||
          path === 'src/shared/db/test-db.ts' ||
          path === 'prisma.config.ts',
      )
      expect(wanted.length).toBeGreaterThan(5)
      for (const [path, contents] of wanted) {
        const file = join(dir, path)
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, contents)
        await expect(run(biome, ['check', '--config-path', dir, file]), path).resolves.toBeDefined()
      }
    })
  }

  it('contain no comments', () => {
    const files = renderManifestFiles(manifestWith('products', 'Product', true))
    for (const path of [
      'src/shared/db/client.ts',
      'src/shared/db/test-db.ts',
      'prisma.config.ts',
      adapterPath,
      adapterTestPath,
    ]) {
      expect(files[path], path).toBeDefined()
      expect(files[path], path).not.toMatch(/\/\/|\/\*/)
    }
  })
})

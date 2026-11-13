import { execFile } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import type { Manifest } from '../packages/cli/src/manifest.js'
import { addResource, renderManifestFiles } from '../packages/cli/src/render.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const makeTempDir = useTempDirs()

async function makeProject(runtime: 'node' | 'cloudflare-workers' = 'cloudflare-workers') {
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

async function withD1() {
  const root = await makeProject()
  await kivo(root, 'add', 'config', '--provider', 'zod')
  const added = await kivo(root, 'add', 'db', '--provider', 'drizzle-d1')
  expect(added.code, added.stderr).toBe(0)
  return root
}

const dbAdapter = 'src/modules/products/adapters/outbound/drizzle-product-repository.adapter.ts'
const dbAdapterTest =
  'src/modules/products/adapters/outbound/drizzle-product-repository.adapter.test.ts'

describe('kivo add db --provider drizzle-d1', () => {
  it('requires config', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'add', 'db', '--provider', 'drizzle-d1')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('db requires config. Run: kivo add config --provider zod')
  })

  it('is not offered on node', async () => {
    const root = await makeProject('node')
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'db', '--provider', 'drizzle-d1')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('not supported on runtime node')
  })

  it('generates the per-request client, drizzle config, binding config and hints', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'db', '--provider', 'drizzle-d1')

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('added db (drizzle-d1)')
    expect(result.stdout).toMatch(/install: npm add drizzle-orm@\S+/)
    expect(result.stdout).toMatch(/install: npm add -D drizzle-kit@\S+ miniflare@\S+/)
    expect(result.stdout).toContain('"d1_databases"')
    expect(result.stdout).toContain('"binding": "DB"')
    expect(result.stdout).toContain('wrangler d1 create')
    expect(result.stdout).toContain('drizzle-kit generate')
    expect(result.stdout).toContain('wrangler d1 migrations apply')
    const client = await read(root, 'src/shared/db/client.ts')
    expect(client).toContain("from 'drizzle-orm/d1'")
    expect(client).toContain('d1Binding')
    expect(client).toContain('export function createDb(env: object)')
    expect(await read(root, 'drizzle.config.ts')).toContain("dialect: 'sqlite'")
    expect(await read(root, 'src/shared/db/test-db.ts')).toContain('Miniflare')
    const config = await read(root, 'src/config.ts')
    expect(config).toContain('D1_BINDING')
    expect(config).toContain('d1Binding: env.D1_BINDING')
    expect(config).not.toContain('DATABASE_URL')
    expect((await readManifest(root)).capabilities.db).toEqual({ provider: 'drizzle-d1' })
  })

  it('is a no-op when rerun', async () => {
    const root = await withD1()

    const again = await kivo(root, 'add', 'db', '--provider', 'drizzle-d1')

    expect(again.code, again.stderr).toBe(0)
    expect(again.stdout).toContain('db is already installed with drizzle-d1')
  })

  it('reports the binding in the --json hints', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'db', '--provider', 'drizzle-d1', '--json')

    expect(JSON.parse(result.stdout).hints.join('\n')).toContain('"binding": "DB"')
  })
})

describe('kivo g resource --adapter db with drizzle-d1', () => {
  it('hints d1 when db is missing on workers', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'g', 'resource', 'products', '--adapter', 'db')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain(
      '--adapter db requires db. Run: kivo add db --provider drizzle-d1',
    )
  })

  it('wires the module with a repository built per request from the binding', async () => {
    const root = await withD1()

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
    expect(result.stdout).toContain('wrangler d1 migrations apply')
    const module = await read(root, 'src/modules/products/products.module.ts')
    expect(module).toContain("import { createDb } from '../../shared/db/client'")
    expect(module).toContain('createDb(env)')
    expect(module).not.toContain('import { db }')
    const adapter = await read(root, dbAdapter)
    expect(adapter).toContain('createDrizzleProductRepository(db: Db)')
    expect(adapter).not.toContain('.changes')
    expect(await read(root, dbAdapterTest)).toContain('createTestDb(schema)')
    expect(await read(root, 'src/modules/products/adapters/outbound/product.schema.ts')).toContain(
      "sqliteTable('products'",
    )
  })

  it('swaps memory to db and back', async () => {
    const root = await withD1()
    await kivo(root, 'g', 'resource', 'products', '--entity', 'product', '--crud')

    const toDb = await kivo(root, 'g', 'resource', 'products', '--adapter', 'db')
    expect(toDb.code, toDb.stderr).toBe(0)
    const toMemory = await kivo(root, 'g', 'resource', 'products', '--adapter', 'memory')

    expect(toMemory.code, toMemory.stderr).toBe(0)
    expect(await read(root, 'src/modules/products/products.module.ts')).not.toContain('shared/db')
  })
})

describe('kivo set runtime with drizzle-d1', () => {
  it('warns and suggests drizzle-sqlite when moving to node', async () => {
    const root = await withD1()

    const result = await kivo(root, 'set', 'runtime', 'node')

    expect(result.code, result.stderr).toBe(0)
    expect(result.stderr).toContain(
      'warning: db provider "drizzle-d1" does not support node. Switch with: kivo add db --provider drizzle-sqlite',
    )
    expect((await readManifest(root)).runtime).toBe('node')
  })
})

const run = promisify(execFile)
const biome = join(import.meta.dirname, '../node_modules/.bin/biome')
const biomeConfig = {
  formatter: { indentStyle: 'space', indentWidth: 2, lineWidth: 100 },
  javascript: { formatter: { quoteStyle: 'single', semicolons: 'asNeeded' } },
  linter: { enabled: true, rules: { preset: 'recommended' } },
  assist: { actions: { source: { organizeImports: 'on' } } },
}

describe('drizzle-d1 templates', () => {
  const names: [string, string][] = [
    ['products', 'Product'],
    ['order-items', 'OrderItem'],
    ['a', 'A'],
    ['a'.repeat(40), `A${'a'.repeat(39)}`],
    ['products', `P${'r'.repeat(39)}`],
  ]

  it.each(names)('pass biome check (crud, openapi off/on): %s / %s', async (name, entity) => {
    const dir = await makeTempDir()
    await writeFile(join(dir, 'biome.json'), JSON.stringify(biomeConfig))
    for (const openapi of [false, true]) {
      const base: Manifest = {
        version: 1,
        runtime: 'cloudflare-workers',
        validation: 'zod',
        modules: {},
        capabilities: {
          config: { provider: 'zod' },
          db: { provider: 'drizzle-d1' },
          ...(openapi ? { openapi: { provider: 'zod-openapi' } } : {}),
        },
        files: {},
        jobs: [],
        schedules: [],
        listeners: [],
        httpClients: [],
        websockets: [],
        mcpTools: [],
      }
      const manifest = addResource(base, name, {
        entity,
        validation: 'zod',
        tests: true,
        crud: true,
        adapter: 'db',
        protected: false,
      })
      const files = renderManifestFiles(manifest)
      const paths = Object.keys(files).filter(
        (path) =>
          path.startsWith(`src/modules/${name}/`) &&
          /(\.module|\.adapter|\.schema)\.ts$/.test(path),
      )
      expect(paths.length).toBeGreaterThan(2)
      for (const path of paths) {
        const file = join(dir, path)
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, files[path] as string)
        await expect(run(biome, ['check', '--config-path', dir, file]), path).resolves.toBeDefined()
      }
    }
  })

  it('contain no comments', async () => {
    const root = await withD1()
    for (const path of [
      'src/shared/db/client.ts',
      'src/shared/db/test-db.ts',
      'drizzle.config.ts',
    ]) {
      expect(await read(root, path), path).not.toMatch(/(^|\s)\/\/|\/\*\s/)
    }
  })
})

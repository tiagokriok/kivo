import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const makeTempDir = useTempDirs()

async function makeProject() {
  const cwd = await makeTempDir()
  await runCli(['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git'], { cwd })
  return join(cwd, 'my-api')
}

async function listFiles(dir: string, prefix = ''): Promise<string[]> {
  const out: string[] = []
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
    const rel = `${prefix}${entry.name}`
    if (entry.isDirectory()) out.push(...(await listFiles(dir, `${rel}/`)))
    else out.push(rel)
  }
  return out.sort()
}

const read = (root: string, path: string) => readFile(join(root, path), 'utf8')
const readManifest = async (root: string) => JSON.parse(await read(root, '.kivo/manifest.json'))
const g = (root: string, ...args: string[]) => runCli(['kivo', 'g', ...args], { cwd: root })
const lines = (result: { stdout: string }) => result.stdout.split('\n').filter(Boolean)
const modules = async (root: string) =>
  (await listFiles(root, 'src/modules/').catch(() => [])).map((path) =>
    path.replace('src/modules/', ''),
  )

const withTests = [
  'src/modules/products/adapters/inbound/products.controller.test.ts',
  'src/modules/products/adapters/inbound/products.controller.ts',
  'src/modules/products/adapters/outbound/in-memory-product-repository.adapter.ts',
  'src/modules/products/application/use-cases/get-product.use-case.test.ts',
  'src/modules/products/application/use-cases/get-product.use-case.ts',
  'src/modules/products/application/use-cases/list-products.use-case.test.ts',
  'src/modules/products/application/use-cases/list-products.use-case.ts',
  'src/modules/products/domain/entities/product.entity.ts',
  'src/modules/products/domain/ports/product-repository.port.ts',
  'src/modules/products/products.module.ts',
]

describe('kivo g resource', () => {
  it('generates the full file set with tests and records the manifest', async () => {
    const root = await makeProject()
    const result = await g(root, 'resource', 'products', '--entity', 'product')

    expect(result.code).toBe(0)
    expect(await modules(root)).toEqual(withTests.map((path) => path.replace('src/modules/', '')))
    expect(lines(result)).toContain('update src/modules.generated.ts')
    expect(await read(root, 'src/modules.generated.ts')).toContain(
      ".route('/products', createProductsModule())",
    )
    const manifest = await readManifest(root)
    expect(manifest.modules.products).toEqual({
      entity: 'Product',
      controllers: ['products'],
      useCases: [
        { name: 'list-products', uses: ['product-repository'] },
        { name: 'get-product', uses: ['product-repository'] },
      ],
      ports: ['product-repository'],
      adapters: [{ name: 'in-memory-product-repository', port: 'product-repository' }],
      resource: {
        entity: 'Product',
        validation: 'zod',
        tests: true,
        crud: false,
        adapter: 'memory',
        protected: false,
      },
    })
    expect(Object.keys(manifest.files).sort()).toEqual(
      [
        ...withTests,
        'src/modules.generated.ts',
        'src/middleware.generated.ts',
        'src/handlers.generated.ts',
        'src/index.ts',
      ].sort(),
    )
  })

  it('renders the zod controller and the module', async () => {
    const root = await makeProject()
    await g(root, 'resource', 'products', '--entity', 'product')

    expect(await read(root, withTests[1] as string)).toMatchSnapshot()
    expect(await read(root, 'src/modules/products/products.module.ts')).toMatchSnapshot()
  })

  it('renders the none controller without zod', async () => {
    const root = await makeProject()
    await g(root, 'resource', 'products', '--entity', 'product', '--validation', 'none')

    const controller = await read(root, withTests[1] as string)
    expect(controller).toMatchSnapshot()
    expect(controller).not.toContain('zod')
    expect((await readManifest(root)).modules.products.resource.validation).toBe('none')
  })

  it('follows the manifest validation when no flag is given', async () => {
    const root = await makeProject()
    await runCli(['kivo', 'set', 'validation', 'none'], { cwd: root })
    await g(root, 'resource', 'products')

    expect((await readManifest(root)).modules.products.resource.validation).toBe('none')
  })

  it('skips tests with --no-tests', async () => {
    const root = await makeProject()
    const result = await g(root, 'resource', 'products', '--no-tests')

    expect(result.code).toBe(0)
    expect((await modules(root)).some((path) => path.endsWith('.test.ts'))).toBe(false)
    expect((await readManifest(root)).modules.products.resource.tests).toBe(false)
  })

  it('defaults the entity to the PascalCase of the name', async () => {
    const root = await makeProject()
    await g(root, 'resource', 'order-items')

    expect(await read(root, 'src/modules/order-items/domain/entities/order-items.entity.ts')).toBe(
      'export type OrderItems = { id: string; name: string }\n',
    )
  })

  it('overrides the entity with a kebab name', async () => {
    const root = await makeProject()
    await g(root, 'resource', 'order-items', '--entity', 'order-item')

    expect(await read(root, 'src/modules/order-items/domain/entities/order-item.entity.ts')).toBe(
      'export type OrderItem = { id: string; name: string }\n',
    )
    expect(await modules(root)).toContain(
      'order-items/adapters/outbound/in-memory-order-item-repository.adapter.ts',
    )
  })

  it('is idempotent', async () => {
    const root = await makeProject()
    await g(root, 'resource', 'products', '--entity', 'product')
    const before = await readManifest(root)
    const again = await g(root, 'resource', 'products', '--entity', 'product')

    expect(again.code).toBe(0)
    expect(lines(again).every((line) => line.startsWith('skip '))).toBe(true)
    expect(await readManifest(root)).toEqual(before)
  })

  it('is idempotent without flags after set validation', async () => {
    const root = await makeProject()
    await g(root, 'resource', 'products', '--no-tests')
    await runCli(['kivo', 'set', 'validation', 'none'], { cwd: root })
    const again = await g(root, 'resource', 'products')

    expect(again.code).toBe(0)
    expect(lines(again).every((line) => line.startsWith('skip '))).toBe(true)
  })

  it('rejects a rerun with different options', async () => {
    const root = await makeProject()
    await g(root, 'resource', 'products', '--entity', 'product')
    const before = await readManifest(root)

    for (const args of [['--entity', 'item'], ['--validation', 'none'], ['--no-tests']]) {
      const result = await g(root, 'resource', 'products', ...args)
      expect(result.code).toBe(2)
      expect(result.stderr).toContain('already exists with different options')
    }
    expect(await readManifest(root)).toEqual(before)
  })

  it('exits 2 when the module already exists as a plain module', async () => {
    const root = await makeProject()
    await g(root, 'module', 'products')
    const before = await modules(root)
    const result = await g(root, 'resource', 'products')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('module "products" already exists and is not a resource')
    expect(await modules(root)).toEqual(before)
  })

  it('exits 2 when the module name collides with another factory name', async () => {
    const root = await makeProject()
    await g(root, 'module', 'a-1')
    const result = await g(root, 'resource', 'a1')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('collides')
  })

  it('--dry-run prints the plan and writes nothing', async () => {
    const root = await makeProject()
    const result = await g(root, 'resource', 'products', '--dry-run')

    expect(result.code).toBe(0)
    expect(lines(result).filter((line) => line.startsWith('create '))).toHaveLength(10)
    expect(await modules(root)).toEqual([])
    expect((await readManifest(root)).modules).toEqual({})
  })

  it('--json reports the changes', async () => {
    const root = await makeProject()
    const result = await g(root, 'resource', 'products', '--json')

    expect(result.code).toBe(0)
    const json = result.json as { ok: boolean; changes: { type: string; path: string }[] }
    expect(json.ok).toBe(true)
    expect(json.changes.map((change) => change.path)).toContain(
      'src/modules/products/products.module.ts',
    )
  })

  it('rejects invalid names, entities and validation values', async () => {
    const root = await makeProject()

    for (const args of [
      ['../evil'],
      ['Products'],
      ['health'],
      ['products', '--entity', 'Product'],
      ['products', '--entity', 'record'],
      ['products', '--entity', '../x'],
      ['products', '--validation', 'yup'],
      ['a'.repeat(41)],
      ['products', '--entity', 'a'.repeat(41)],
    ]) {
      const result = await g(root, 'resource', ...args)
      expect(result.code, args.join(' ')).toBe(2)
    }
    expect(await modules(root)).toEqual([])
  })

  it('rejects resource flags on other generators', async () => {
    const root = await makeProject()
    const result = await g(root, 'module', 'users', '--entity', 'user')

    expect(result.code).toBe(2)
  })

  it('conflicts on an edited generated file and leaves it untouched', async () => {
    const root = await makeProject()
    await g(root, 'resource', 'products')
    const path = 'src/modules/products/domain/entities/products.entity.ts'
    await writeFile(join(root, path), 'export type Products = { id: string }\n')
    const result = await g(root, 'resource', 'products')

    expect(result.code).toBe(3)
    expect(await read(root, path)).toBe('export type Products = { id: string }\n')
  })

  it('lets other generators build on the resource port', async () => {
    const root = await makeProject()
    await g(root, 'resource', 'products', '--entity', 'product')
    const result = await g(
      root,
      'use-case',
      'products/delete-product',
      '--uses',
      'product-repository',
    )

    expect(result.code).toBe(0)
  })

  it('is fully removed by remove module', async () => {
    const root = await makeProject()
    await g(root, 'resource', 'products', '--entity', 'product')
    const result = await runCli(['kivo', 'remove', 'module', 'products'], { cwd: root })

    expect(result.code).toBe(0)
    expect(await modules(root)).toEqual([])
    const manifest = await readManifest(root)
    expect(manifest.modules).toEqual({})
    expect(Object.keys(manifest.files).sort()).toEqual([
      'src/handlers.generated.ts',
      'src/index.ts',
      'src/middleware.generated.ts',
      'src/modules.generated.ts',
    ])
  })

  it('keeps blocks added later when the resource is regenerated', async () => {
    const root = await makeProject()
    await g(root, 'resource', 'todos')
    await g(root, 'port', 'todos/cache')
    await g(root, 'use-case', 'todos/foo', '--uses', 'todos-repository')
    await g(root, 'adapter', 'todos/d1-todos-repository', '--port', 'todos-repository')
    const before = await readManifest(root)
    const again = await g(root, 'resource', 'todos')

    expect(again.code).toBe(0)
    expect(lines(again).every((line) => line.startsWith('skip '))).toBe(true)
    expect(await readManifest(root)).toEqual(before)
    expect(before.modules.todos.ports).toEqual(['todos-repository', 'cache'])
    expect(before.modules.todos.useCases.map((item: { name: string }) => item.name)).toEqual([
      'list-todos',
      'get-todos',
      'foo',
    ])
    expect(await read(root, 'src/modules/todos/application/use-cases/foo.use-case.ts')).toContain(
      'createFoo',
    )
  })

  it('renders adapters against the resource port as working stubs', async () => {
    const root = await makeProject()
    await g(root, 'resource', 'todos')
    await g(root, 'adapter', 'todos/d1-todos-repository', '--port', 'todos-repository')

    expect(
      await read(root, 'src/modules/todos/adapters/outbound/d1-todos-repository.adapter.ts'),
    ).toBe(`import type { TodosRepository } from '../../domain/ports/todos-repository.port'

export function createD1TodosRepository(): TodosRepository {
  return {
    list: async () => [],
    getById: async () => undefined,
  }
}
`)
  })

  it('treats g controller on a resource as a no-op', async () => {
    const root = await makeProject()
    await g(root, 'resource', 'todos')
    const modulePath = 'src/modules/todos/todos.module.ts'
    await writeFile(join(root, modulePath), `${await read(root, modulePath)}export const x = 1\n`)
    const result = await g(root, 'controller', 'todos')

    expect(result.code).toBe(0)
    expect(lines(result).every((line) => line.startsWith('skip '))).toBe(true)
    expect(result.stdout).not.toContain('not rewired')
  })

  it('hints how to install zod when the project lacks it', async () => {
    const root = await makeProject()
    const pkgPath = join(root, 'package.json')
    const pkg = JSON.parse(await read(root, 'package.json'))
    delete pkg.dependencies.zod
    delete pkg.dependencies['@hono/zod-validator']
    await writeFile(pkgPath, JSON.stringify(pkg))
    const result = await g(root, 'resource', 'todos')

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('add zod @hono/zod-validator')
    expect((await g(root, 'resource', 'items', '--validation', 'none')).stdout).not.toContain(
      'add zod',
    )
  })

  it('keeps the stored tests flag on a plain rerun', async () => {
    const root = await makeProject()
    await g(root, 'resource', 'todos', '--no-tests')
    const again = await g(root, 'resource', 'todos')

    expect(again.code).toBe(0)
    expect(lines(again).every((line) => line.startsWith('skip '))).toBe(true)
    expect((await readManifest(root)).modules.todos.resource.tests).toBe(false)
  })

  it('builds the services once in the module', async () => {
    const root = await makeProject()
    await g(root, 'resource', 'todos')

    expect(await read(root, 'src/modules/todos/todos.module.ts')).toContain(
      'createTodosController(() => services)',
    )
  })
  describe('--crud', () => {
    const crudFiles = [
      'src/modules/products/application/use-cases/create-product.use-case.test.ts',
      'src/modules/products/application/use-cases/create-product.use-case.ts',
      'src/modules/products/application/use-cases/delete-product.use-case.test.ts',
      'src/modules/products/application/use-cases/delete-product.use-case.ts',
      'src/modules/products/application/use-cases/update-product.use-case.test.ts',
      'src/modules/products/application/use-cases/update-product.use-case.ts',
    ]

    it('adds create, update and delete use cases, routes and tests', async () => {
      const root = await makeProject()
      const result = await g(root, 'resource', 'products', '--entity', 'product', '--crud')

      expect(result.code).toBe(0)
      expect(await modules(root)).toEqual(
        [...withTests, ...crudFiles].map((path) => path.replace('src/modules/', '')).sort(),
      )
      const manifest = await readManifest(root)
      expect(manifest.modules.products.resource.crud).toBe(true)
      expect(manifest.modules.products.useCases.map((item: { name: string }) => item.name)).toEqual(
        ['list-products', 'get-product', 'create-product', 'update-product', 'delete-product'],
      )
    })

    it('renders the zod controller, the none controller, the port, the adapter and the module', async () => {
      const zod = await makeProject()
      await g(zod, 'resource', 'products', '--entity', 'product', '--crud')
      const none = await makeProject()
      await g(none, 'resource', 'products', '--entity', 'product', '--crud', '--validation', 'none')

      expect(await read(zod, withTests[1] as string)).toMatchSnapshot()
      expect(await read(none, withTests[1] as string)).toMatchSnapshot()
      expect(await read(none, withTests[1] as string)).not.toContain('zod')
      expect(await read(zod, withTests[7] as string)).toBe(
        'export type Product = { id: string; name: string }\n',
      )
      expect(await read(zod, withTests[8] as string)).toMatchSnapshot()
      expect(await read(zod, withTests[2] as string)).toMatchSnapshot()
      expect(await read(zod, 'src/modules/products/products.module.ts')).toMatchSnapshot()
      expect(await read(zod, crudFiles[5] as string)).toMatchSnapshot()
      expect(await read(zod, crudFiles[0] as string)).toMatchSnapshot()
    })

    it('skips crud tests with --no-tests', async () => {
      const root = await makeProject()
      await g(root, 'resource', 'products', '--entity', 'product', '--crud', '--no-tests')

      expect((await modules(root)).some((path) => path.endsWith('.test.ts'))).toBe(false)
      expect((await modules(root)).filter((path) => path.includes('use-cases/'))).toHaveLength(5)
    })

    it('keeps crud on a plain rerun', async () => {
      const root = await makeProject()
      await g(root, 'resource', 'products', '--entity', 'product', '--crud')
      const before = await readManifest(root)
      const again = await g(root, 'resource', 'products', '--entity', 'product')

      expect(again.code).toBe(0)
      expect(lines(again).every((line) => line.startsWith('skip '))).toBe(true)
      expect(await readManifest(root)).toEqual(before)
    })

    it('is idempotent with --crud', async () => {
      const root = await makeProject()
      await g(root, 'resource', 'products', '--crud')
      const again = await g(root, 'resource', 'products', '--crud')

      expect(again.code).toBe(0)
      expect(lines(again).every((line) => line.startsWith('skip '))).toBe(true)
    })

    it('upgrades a list+get resource through the normal plan', async () => {
      const root = await makeProject()
      await g(root, 'resource', 'products', '--entity', 'product')
      const upgraded = await g(root, 'resource', 'products', '--entity', 'product', '--crud')

      expect(upgraded.code).toBe(0)
      const out = lines(upgraded)
      for (const path of crudFiles) expect(out).toContain(`create ${path}`)
      for (const path of [withTests[1], withTests[2], withTests[8], withTests[9]]) {
        expect(out).toContain(`update ${path}`)
      }
      expect(out).toContain('skip src/modules/products/domain/entities/product.entity.ts')
      expect((await readManifest(root)).modules.products.resource.crud).toBe(true)
      const fresh = await makeProject()
      await g(fresh, 'resource', 'products', '--entity', 'product', '--crud')
      expect(await read(root, withTests[1] as string)).toBe(
        await read(fresh, withTests[1] as string),
      )
    })

    it('conflicts on an edited file when upgrading and writes nothing', async () => {
      const root = await makeProject()
      await g(root, 'resource', 'products', '--entity', 'product')
      const path = withTests[1] as string
      await writeFile(join(root, path), `${await read(root, path)}export const x = 1\n`)
      const before = await readManifest(root)
      const result = await g(root, 'resource', 'products', '--entity', 'product', '--crud')

      expect(result.code).toBe(3)
      expect(await readManifest(root)).toEqual(before)
      expect(await modules(root)).toEqual(withTests.map((p) => p.replace('src/modules/', '')))
    })

    it('rewrites stub adapters for the crud port', async () => {
      const root = await makeProject()
      await g(root, 'resource', 'todos', '--crud')
      await g(root, 'adapter', 'todos/d1-todos-repository', '--port', 'todos-repository')

      expect(
        await read(root, 'src/modules/todos/adapters/outbound/d1-todos-repository.adapter.ts'),
      ).toMatchSnapshot()
    })

    it('rejects --crud on other generators and set', async () => {
      const root = await makeProject()

      expect((await g(root, 'module', 'users', '--crud')).code).toBe(2)
      expect(
        (await runCli(['kivo', 'set', 'validation', 'none', '--crud'], { cwd: root })).code,
      ).toBe(2)
    })

    it('is fully removed by remove module', async () => {
      const root = await makeProject()
      await g(root, 'resource', 'products', '--entity', 'product', '--crud')
      const result = await runCli(['kivo', 'remove', 'module', 'products'], { cwd: root })

      expect(result.code).toBe(0)
      expect(await modules(root)).toEqual([])
    })
  })
})

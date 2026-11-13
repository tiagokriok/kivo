import { execFile } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { capabilities } from '../packages/cli/src/capabilities.js'
import type { Manifest } from '../packages/cli/src/manifest.js'
import { openApiFile } from '../packages/cli/src/openapi-templates.js'
import { addResource, renderManifestFiles } from '../packages/cli/src/render.js'
import {
  renderOpenApiController,
  renderResourceFiles,
  resourceNames,
} from '../packages/cli/src/render-resource.js'
import { versions } from '../packages/cli/src/versions.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const run = promisify(execFile)
const makeTempDir = useTempDirs()
const biome = join(import.meta.dirname, '../node_modules/.bin/biome')

const OPENAPI = 'src/openapi.generated.ts'
const REGISTRY = 'src/modules.generated.ts'
const controller = (name: string) => `src/modules/${name}/adapters/inbound/${name}.controller.ts`
const moduleFile = (name: string) => `src/modules/${name}/${name}.module.ts`

async function makeProject(...flags: string[]) {
  const cwd = await makeTempDir()
  await runCli(['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', ...flags], {
    cwd,
  })
  return join(cwd, 'my-api')
}

const kivo = (root: string, ...args: string[]) => runCli(['kivo', ...args], { cwd: root })
const read = (root: string, path: string) => readFile(join(root, path), 'utf8')
const manifestOf = async (root: string) => JSON.parse(await read(root, '.kivo/manifest.json'))

const manifestWith = (
  runtime: Manifest['runtime'],
  crud: boolean,
  name = 'products',
  entity = 'Product',
): Manifest => {
  const base: Manifest = {
    version: 1,
    runtime,
    validation: 'zod',
    modules: {},
    capabilities: { openapi: { provider: 'zod-openapi' } },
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
    adapter: 'memory',
    protected: false,
  })
}

describe('openapi capability', () => {
  it('is registered with a zod-openapi provider for both runtimes requiring zod', () => {
    const provider = capabilities.openapi?.providers['zod-openapi']

    expect(provider?.runtimes).toEqual(['cloudflare-workers', 'node'])
    expect(provider?.requires).toEqual({ validation: 'zod', resourceValidation: 'zod' })
    expect(provider?.dependencies).toEqual([
      `@hono/zod-openapi@${versions.honoZodOpenapi}`,
      `@hono/swagger-ui@${versions.honoSwaggerUi}`,
      `zod@${versions.zod}`,
    ])
  })

  it('exits 2 with the set validation hint when validation is none', async () => {
    const root = await makeProject('--validation', 'none')

    const result = await kivo(root, 'add', 'openapi', '--provider', 'zod-openapi')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('openapi requires validation zod. Run: kivo set validation zod')
    expect((await manifestOf(root)).capabilities).toEqual({})
  })

  it('refuses to switch validation to none while installed', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'openapi', '--provider', 'zod-openapi')

    const result = await kivo(root, 'set', 'validation', 'none')

    expect(result.code).toBe(2)
  })

  it.each(['cloudflare-workers', 'node'] as const)(
    'installs docs wiring and re-renders existing resource controllers (%s)',
    async (runtime) => {
      const root = await makeProject('--runtime', runtime)
      await kivo(root, 'g', 'resource', 'products', '--entity', 'product', '--crud')
      await kivo(root, 'g', 'module', 'orders')
      await kivo(root, 'g', 'controller', 'orders')
      const plainController = await read(root, controller('orders'))

      const result = await kivo(root, 'add', 'openapi', '--provider', 'zod-openapi')

      expect(result.code, result.stderr).toBe(0)
      expect(result.stdout).toContain(controller('products'))
      expect(result.stdout).toContain(OPENAPI)
      const products = await read(root, controller('products'))
      expect(products).toContain("from '@hono/zod-openapi'")
      expect(products).toContain('new OpenAPIHono<AppEnv>()')
      expect(products).toContain('.openapi(patchRoute')
      expect(products).not.toContain('zValidator')
      expect(await read(root, moduleFile('products'))).toContain('new OpenAPIHono<AppEnv>()')
      expect(await read(root, controller('orders'))).toBe(plainController)
      const registry = await read(root, REGISTRY)
      expect(registry).toContain("import { OpenAPIHono } from '@hono/zod-openapi'")
      expect(registry).toContain(".doc('/openapi.json', openApiDocument)")
      expect(registry).toContain(".get('/docs', docsHandler)")
      const docs = await read(root, OPENAPI)
      expect(docs).toContain("import pkg from '../package.json'")
      expect(docs).toContain('title: pkg.name')
      expect(docs).toContain('version: pkg.version')
      expect(docs).toContain("swaggerUI({ url: '/openapi.json' })")
      expect((await manifestOf(root)).capabilities).toEqual({
        openapi: { provider: 'zod-openapi' },
      })
    },
  )

  it('conflicts on an edited resource controller and writes nothing', async () => {
    const root = await makeProject()
    await kivo(root, 'g', 'resource', 'products', '--entity', 'product')
    const edited = `${await read(root, controller('products'))}\nexport const mine = 1\n`
    await writeFile(join(root, controller('products')), edited)

    const result = await kivo(root, 'add', 'openapi', '--provider', 'zod-openapi')

    expect(result.code).toBe(3)
    expect(result.stdout).toContain(`conflict ${controller('products')}`)
    expect(await read(root, controller('products'))).toBe(edited)
    expect((await manifestOf(root)).capabilities).toEqual({})
  })

  it('renders new resources as openapi routes once installed', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'openapi', '--provider', 'zod-openapi')

    const result = await kivo(root, 'g', 'resource', 'items', '--crud')

    expect(result.code, result.stderr).toBe(0)
    const items = await read(root, controller('items'))
    expect(items).toContain("import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi'")
    expect(items).toContain("path: '/{id}'")
    expect(items).toContain('404:')
    expect(items).toContain('400:')
    expect(await read(root, REGISTRY)).toContain(".route('/items', createItemsModule())")
  })

  it('keeps the plain controller when not installed', () => {
    const files = renderManifestFiles({ ...manifestWith('node', true), capabilities: {} })

    expect(files[controller('products')]).toContain('zValidator')
    expect(Object.keys(files)).not.toContain(OPENAPI)
    expect(files[REGISTRY]).not.toContain('OpenAPIHono')
  })
})

describe('openapi templates', () => {
  const biomeConfig = {
    formatter: { indentStyle: 'space', indentWidth: 2, lineWidth: 100 },
    javascript: { formatter: { quoteStyle: 'single', semicolons: 'asNeeded' } },
    linter: { enabled: true, rules: { preset: 'recommended' } },
    assist: { actions: { source: { organizeImports: 'on' } } },
  }
  const long = (letter: string, size: number) => letter.repeat(size)
  const cases: [string, string][] = [
    ['products', 'Product'],
    ['order-items', 'OrderItem'],
    ['a', 'A'],
    [long('a', 40), `A${long('a', 39)}`],
    [`${long('a', 20)}-${long('b', 19)}`, `A${long('a', 19)}B${long('b', 18)}`],
    ['products', `P${long('r', 39)}`],
  ]

  it.each(cases.flatMap(([name, entity]) => [true, false].map((crud) => [name, entity, crud])))(
    'pass biome check: %s / %s (crud %s)',
    async (name, entity, crud) => {
      const dir = await makeTempDir()
      await writeFile(join(dir, 'biome.json'), JSON.stringify(biomeConfig))
      const files = renderManifestFiles(
        manifestWith('node', crud as boolean, name as string, entity as string),
      )
      for (const [path, contents] of Object.entries(files)) {
        if (!path.startsWith(`src/modules/${name}/`) && ![REGISTRY, OPENAPI].includes(path)) {
          continue
        }
        const file = join(dir, path)
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, contents)
        await expect(run(biome, ['check', '--config-path', dir, file]), path).resolves.toBeDefined()
      }
    },
  )

  it('registry with no modules passes biome check', async () => {
    const dir = await makeTempDir()
    await writeFile(join(dir, 'biome.json'), JSON.stringify(biomeConfig))
    const files = renderManifestFiles({ ...manifestWith('node', false), modules: {} })
    const file = join(dir, 'registry.ts')
    await writeFile(file, files[REGISTRY] as string)

    await expect(run(biome, ['check', '--config-path', dir, file])).resolves.toBeDefined()
  })

  it('contain no comments, node:, process or Buffer', () => {
    const files = renderManifestFiles(manifestWith('cloudflare-workers', true))
    for (const [path, contents] of Object.entries(files)) {
      expect(contents, path).not.toMatch(/node:|\bprocess\b|\bBuffer\b|\/\/|\/\*/)
    }
  })
})

const biomeConfigForGuard = {
  formatter: { indentStyle: 'space', indentWidth: 2, lineWidth: 100 },
  javascript: { formatter: { quoteStyle: 'single', semicolons: 'asNeeded' } },
  linter: { enabled: true, rules: { preset: 'recommended' } },
  assist: { actions: { source: { organizeImports: 'on' } } },
}

describe('openapi review fixes', () => {
  it('pins dependencies in the install hint', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'add', 'openapi', '--provider', 'zod-openapi')

    expect(result.stdout).toContain(
      `install: npm add @hono/zod-openapi@${versions.honoZodOpenapi} @hono/swagger-ui@${versions.honoSwaggerUi} zod@${versions.zod}`,
    )
  })

  it('add rejects when a resource uses validation none', async () => {
    const root = await makeProject()
    await kivo(root, 'g', 'resource', 'products', '--validation', 'none')

    const result = await kivo(root, 'add', 'openapi', '--provider', 'zod-openapi')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('products')
    expect(result.stderr).toContain('kivo remove module products')
    expect((await manifestOf(root)).capabilities).toEqual({})
  })

  it('g resource --validation none is rejected while openapi is installed', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'openapi', '--provider', 'zod-openapi')

    const result = await kivo(root, 'g', 'resource', 'items', '--validation', 'none')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('openapi')
    expect(Object.keys((await manifestOf(root)).modules)).toEqual([])
  })

  it('renderResourceFiles returns nothing for a module without a resource', () => {
    const manifest: Manifest = { ...manifestWith('node', true), modules: {} }

    expect(renderResourceFiles(manifest, 'products')).toEqual({})
  })

  it.each([true, false])('guarded controller passes biome check (crud %s)', async (crud) => {
    const dir = await makeTempDir()
    await writeFile(join(dir, 'biome.json'), JSON.stringify(biomeConfigForGuard))
    const source = renderOpenApiController(
      resourceNames('products', { entity: 'Product', adapter: 'memory' }),
      crud,
      {
        guarded: true,
      },
    )
    const file = join(dir, 'products.controller.ts')
    await writeFile(file, source)

    await expect(run(biome, ['check', '--config-path', dir, file])).resolves.toBeDefined()
    expect(source).toContain(
      "import { requireAuth } from '../../../../shared/middleware/require-auth.middleware'",
    )
    expect(source).toContain('.use(requireAuth)')
    expect(source).toContain('security: [{ bearer: [] }]')
    expect(source).toContain('401:')
  })

  it('unguarded controller has no auth', () => {
    const source = renderOpenApiController(
      resourceNames('products', { entity: 'Product', adapter: 'memory' }),
      true,
    )

    expect(source).not.toContain('requireAuth')
    expect(source).not.toContain('security')
    expect(source).not.toContain('401')
  })

  it('openApiFile adds the bearer scheme only when guarded', () => {
    expect(openApiFile({ guarded: true })).toContain(
      "export const bearerScheme = { type: 'http', scheme: 'bearer' } as const",
    )
    expect(openApiFile({ guarded: false })).not.toContain('securitySchemes')
    expect(openApiFile()).not.toContain('securitySchemes')
  })
})

describe('openapi composed with db and auth', () => {
  const withResource = (overrides: { adapter?: 'db' | 'memory'; protected?: boolean }) => {
    const manifest = manifestWith('node', true)
    const entry = manifest.modules.products as Manifest['modules'][string]
    return {
      ...manifest,
      modules: {
        products: {
          ...entry,
          resource: { ...(entry.resource as NonNullable<typeof entry.resource>), ...overrides },
        },
      },
    }
  }

  it('renders the db adapter wiring in an openapi module', () => {
    const files = renderManifestFiles(withResource({ adapter: 'db' }))
    const module = files['src/modules/products/products.module.ts'] as string

    expect(module).toContain("import { OpenAPIHono } from '@hono/zod-openapi'")
    expect(module).toContain("import { db } from '../../shared/db/client'")
    expect(module).toContain('createDrizzleProductRepository(db)')
  })

  it('guards protected resources and declares the bearer scheme', () => {
    const files = renderManifestFiles(withResource({ protected: true }))

    expect(files[controller('products')]).toContain('app.use(requireAuth)')
    expect(files[OPENAPI]).toContain('bearerScheme')
    expect(files[REGISTRY]).toContain(
      "app.openAPIRegistry.registerComponent('securitySchemes', 'bearer', bearerScheme)",
    )
  })

  it('leaves unprotected resources and the scheme out', () => {
    const files = renderManifestFiles(withResource({ protected: false }))

    expect(files[controller('products')]).not.toContain('requireAuth')
    expect(files[OPENAPI]).not.toContain('bearerScheme')
    expect(files[REGISTRY]).not.toContain('registerComponent')
  })
})

describe('openapi guarded registry', () => {
  it('passes biome check with a protected resource', async () => {
    const dir = await makeTempDir()
    await writeFile(join(dir, 'biome.json'), JSON.stringify(biomeConfigForGuard))
    const base = manifestWith('node', true)
    const entry = base.modules.products as Manifest['modules'][string]
    const manifest = {
      ...base,
      modules: {
        products: {
          ...entry,
          resource: { ...(entry.resource as NonNullable<typeof entry.resource>), protected: true },
        },
      },
    }
    const files = renderManifestFiles(manifest)
    for (const path of [REGISTRY, OPENAPI]) {
      const file = join(dir, path.replace('src/', ''))
      await writeFile(file, files[path] as string)
      await expect(run(biome, ['check', '--config-path', dir, file]), path).resolves.toBeDefined()
    }
  })
})

describe('openapi security for every auth provider', () => {
  const dbFor = { 'cloudflare-workers': 'drizzle-d1', node: 'drizzle-sqlite' } as const
  const cases = Object.keys(capabilities.auth?.providers ?? {}).flatMap((provider) =>
    (['cloudflare-workers', 'node'] as const).map((runtime) => ({ provider, runtime })),
  )

  it.each(cases)(
    '$provider on $runtime declares bearer on the protected controller and registry',
    async ({ provider, runtime }) => {
      const root = await makeProject('--runtime', runtime)
      const steps = [
        ['add', 'config', '--provider', 'zod'],
        ...(provider === 'better-auth' ? [['add', 'db', '--provider', dbFor[runtime]]] : []),
        ['add', 'auth', '--provider', provider],
        ['add', 'openapi', '--provider', 'zod-openapi'],
        ['g', 'resource', 'notes', '--crud', '--protected'],
      ]
      for (const step of steps) {
        const result = await kivo(root, ...step)
        expect(result.code, result.stderr).toBe(0)
      }

      expect(await read(root, controller('notes'))).toContain('security: [{ bearer: [] }]')
      expect(await read(root, REGISTRY)).toContain('registerComponent')
      expect(await read(root, OPENAPI)).toContain('bearerScheme')
    },
    60_000,
  )
})

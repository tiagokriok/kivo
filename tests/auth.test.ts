import { execFile } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import type { CapabilityRegistry } from '../packages/cli/src/capabilities.js'
import { capabilities, renderMiddlewareRegistry } from '../packages/cli/src/capabilities.js'
import type { Manifest } from '../packages/cli/src/manifest.js'
import { renderManifestFiles } from '../packages/cli/src/render.js'
import { versions } from '../packages/cli/src/versions.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const run = promisify(execFile)
const makeTempDir = useTempDirs()
const biome = join(import.meta.dirname, '../node_modules/.bin/biome')

const USER = 'src/shared/auth/auth-user.ts'
const CLERK = 'src/shared/auth/clerk-auth.middleware.ts'
const REQUIRE = 'src/shared/middleware/require-auth.middleware.ts'
const ENV = 'src/env.ts'
const CONFIG = 'src/config.ts'
const REGISTRY = 'src/middleware.generated.ts'

async function makeProject(...flags: string[]) {
  const cwd = await makeTempDir()
  await runCli(['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', ...flags], {
    cwd,
  })
  return join(cwd, 'my-api')
}

const kivo = (root: string, ...args: string[]) => runCli(['kivo', ...args], { cwd: root })
const manifestOf = async (root: string) =>
  JSON.parse(await readFile(join(root, '.kivo/manifest.json'), 'utf8'))
const read = (root: string, path: string) => readFile(join(root, path), 'utf8')

async function withAuth(...flags: string[]) {
  const root = await makeProject(...flags)
  await kivo(root, 'add', 'config', '--provider', 'zod')
  const added = await kivo(root, 'add', 'auth', '--provider', 'clerk')
  expect(added.code, added.stderr).toBe(0)
  return root
}

const runtimes = ['cloudflare-workers', 'node'] as const

describe('auth capability', () => {
  it('registers a clerk provider for both runtimes requiring config', () => {
    const clerk = capabilities.auth?.providers.clerk

    expect(clerk?.runtimes).toEqual(['cloudflare-workers', 'node'])
    expect(clerk?.requires?.capabilities).toEqual(['config'])
    expect(clerk?.dependencies).toEqual([`@clerk/hono@${versions.clerkHono}`])
  })

  it('exits 2 without config and points at the fix', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'add', 'auth', '--provider', 'clerk')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('auth requires config. Run: kivo add config --provider zod')
    expect((await manifestOf(root)).capabilities).toEqual({})
  })

  it.each(runtimes)(
    'adds user type, guard, provider, env and config keys (%s)',
    async (runtime) => {
      const root = await withAuth('--runtime', runtime)

      expect((await manifestOf(root)).capabilities.auth).toEqual({ provider: 'clerk' })
      expect(await read(root, USER)).toContain('export type AuthUser')
      expect(await read(root, REQUIRE)).toContain("{ error: 'Unauthorized' }, 401")
      expect(await read(root, CLERK)).toContain("from '@clerk/hono'")
      expect(await read(root, ENV)).toContain('Variables: { user: AuthUser | null }')
      const config = await read(root, CONFIG)
      for (const key of ['CLERK_SECRET_KEY', 'CLERK_PUBLISHABLE_KEY', 'CLERK_JWT_KEY']) {
        expect(config).toContain(key)
      }
      expect(config).toContain('clerkJwtKey: env.CLERK_JWT_KEY')
      expect((await manifestOf(root)).files[ENV]).toBeDefined()
    },
  )

  it('hints a pinned install', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'auth', '--provider', 'clerk')

    expect(result.stdout).toContain(`add @clerk/hono@${versions.clerkHono}`)
  })

  it.each(runtimes)(
    'config requires keys in production and takes authorized parties (%s)',
    async (runtime) => {
      const root = await withAuth('--runtime', runtime)

      const config = await read(root, CONFIG)
      expect(config).toContain('superRefine')
      expect(config).toContain("env.APP_ENV !== 'production'")
      expect(config).toContain('CLERK_AUTHORIZED_PARTIES')
      expect(config).toContain('clerkAuthorizedParties: env.CLERK_AUTHORIZED_PARTIES')
    },
  )

  it('builds the clerk middleware once per runtime', async () => {
    const node = await read(await withAuth('--runtime', 'node'), CLERK)
    const workers = await read(await withAuth('--runtime', 'cloudflare-workers'), CLERK)

    expect(node).toMatch(/^const clerk = /m)
    expect(node).not.toContain('WeakMap')
    expect(workers).toContain('new WeakMap')
    expect(workers).toContain('authorizedParties: config.clerkAuthorizedParties')
  })

  it('adopts a starter env.ts that only differs by formatting', async () => {
    const root = await makeProject('--runtime', 'node')
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ devDependencies: { '@biomejs/biome': '*' } }),
    )
    await writeFile(join(root, 'biome.json'), '{}')
    await mkdir(join(root, 'node_modules/.bin'), { recursive: true })
    await writeFile(join(root, 'node_modules/.bin/biome'), '')
    await writeFile(
      join(root, ENV),
      'import type { HttpBindings } from "@hono/node-server"\n\nexport type AppEnv = { Bindings: HttpBindings }\n',
    )
    const exec = (cmd: string, _args: string[], _cwd: string, input?: string) =>
      cmd.endsWith('biome') ? { code: 0, stdout: (input ?? '').replaceAll("'", '"') } : undefined
    await runCli(['kivo', 'add', 'config', '--provider', 'zod'], { cwd: root, exec })

    const result = await runCli(['kivo', 'add', 'auth', '--provider', 'clerk'], {
      cwd: root,
      exec,
    })

    expect(result.code, result.stdout + result.stderr).toBe(0)
    expect(await read(root, ENV)).toContain('Variables: { user: AuthUser | null }')
  })

  it.each([
    ['cloudflare-workers', 'node', 'HttpBindings'],
    ['node', 'cloudflare-workers', 'CloudflareBindings'],
  ] as const)('set runtime from %s to %s keeps env.ts consistent', async (from, to, bindings) => {
    const root = await withAuth('--runtime', from)

    const result = await kivo(root, 'set', 'runtime', to)

    expect(result.code, result.stdout + result.stderr).toBe(0)
    const env = await read(root, ENV)
    expect(env).toContain(`Bindings: ${bindings}; Variables: { user: AuthUser | null }`)
    expect(env).toContain("import type { AuthUser } from './shared/auth/auth-user'")
    expect(await read(root, CLERK)).toContain(to === 'node' ? 'const clerk = ' : 'new WeakMap')
    expect((await kivo(root, 'add', 'auth', '--provider', 'clerk')).code).toBe(0)
  })

  it('config has no clerk keys without auth', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')

    expect(await read(root, CONFIG)).not.toContain('CLERK')
    expect(await read(root, ENV)).not.toContain('Variables')
  })

  it('registers auth after cors and before rate-limit', async () => {
    const root = await makeProject()
    for (const [name, provider] of [
      ['config', 'zod'],
      ['rate-limit', 'memory'],
      ['cors', 'hono'],
      ['logger', 'console'],
      ['auth', 'clerk'],
    ] as const) {
      expect((await kivo(root, 'add', name, '--provider', provider)).code).toBe(0)
    }

    const registry = await read(root, REGISTRY)
    const calls = [...registry.matchAll(/app\.use\((\w+)/g)].map((match) => match[1])
    expect(calls).toEqual(['requestLogger', 'corsMiddleware', 'clerkAuth', 'rateLimit'])
  })

  it('refuses to adopt an edited env.ts', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')
    await writeFile(join(root, ENV), `${await read(root, ENV)}export type Extra = string\n`)

    const result = await kivo(root, 'add', 'auth', '--provider', 'clerk')

    expect(result.code).toBe(3)
    expect(result.stdout).toContain(`conflict ${ENV}`)
    expect((await manifestOf(root)).capabilities.auth).toBeUndefined()
  })

  it('swapping providers rewrites provider files through the plan', async () => {
    const root = await withAuth()
    const clerkFiles = capabilities.auth?.providers.clerk?.files
    const swapRegistry: CapabilityRegistry = {
      ...capabilities,
      auth: {
        providers: {
          ...capabilities.auth?.providers,
          other: {
            runtimes: ['cloudflare-workers', 'node'],
            dependencies: [],
            requires: { capabilities: ['config'] },
            middleware: { imports: [], call: 'otherAuth' },
            files: (manifest) => {
              const { [CLERK]: _clerk, ...rest } = clerkFiles?.(manifest) ?? {}
              return { ...rest, 'src/shared/auth/other.middleware.ts': 'export {}\n' }
            },
          },
        },
      },
    }

    const result = await runCli(['kivo', 'add', 'auth', '--provider', 'other'], {
      cwd: root,
      capabilities: swapRegistry,
    })

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('swapped auth from clerk to other')
    expect(result.stdout).toContain(`delete ${CLERK}`)
    expect(result.stdout).toContain('create src/shared/auth/other.middleware.ts')
  })
})

describe('g resource --protected', () => {
  it('exits 2 without auth', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'g', 'resource', 'notes', '--protected')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('--protected requires auth. Run: kivo add auth')
    expect((await manifestOf(root)).modules.notes).toBeUndefined()
  })

  it.each(runtimes)('wraps routes with requireAuth and records it (%s)', async (runtime) => {
    const root = await withAuth('--runtime', runtime)

    const result = await kivo(root, 'g', 'resource', 'notes', '--crud', '--protected')

    expect(result.code, result.stderr).toBe(0)
    expect((await manifestOf(root)).modules.notes.resource.protected).toBe(true)
    const controller = await read(root, 'src/modules/notes/adapters/inbound/notes.controller.ts')
    expect(controller).toContain(
      "import { requireAuth } from '../../../../shared/middleware/require-auth.middleware'",
    )
    expect(controller).toContain('.use(requireAuth)')
    const test = await read(root, 'src/modules/notes/adapters/inbound/notes.controller.test.ts')
    expect(test).toContain("c.set('user', { id: 'user-1' })")
    expect(test).toContain('401')
  })

  it('leaves unprotected resources untouched', async () => {
    const root = await withAuth()

    await kivo(root, 'g', 'resource', 'notes')

    const controller = await read(root, 'src/modules/notes/adapters/inbound/notes.controller.ts')
    expect(controller).not.toContain('requireAuth')
    expect((await manifestOf(root)).modules.notes.resource.protected).toBe(false)
  })

  it('rejects the flag outside resource generation', async () => {
    const root = await withAuth()

    expect((await kivo(root, 'g', 'module', 'orders', '--protected')).code).toBe(2)
    expect((await kivo(root, 'add', 'cors', '--protected')).code).toBe(2)
  })

  it('can protect an existing resource later', async () => {
    const root = await withAuth()
    await kivo(root, 'g', 'resource', 'notes')

    const result = await kivo(root, 'g', 'resource', 'notes', '--protected')

    expect(result.code, result.stderr).toBe(0)
    const controller = await read(root, 'src/modules/notes/adapters/inbound/notes.controller.ts')
    expect(controller).toContain('.use(requireAuth)')
  })
})

describe('rendered auth files', () => {
  const manifestFor = (runtime: Manifest['runtime']): Manifest => ({
    version: 1,
    runtime,
    validation: 'zod',
    modules: {
      notes: {
        entity: 'Note',
        controllers: ['notes'],
        useCases: [],
        ports: [],
        adapters: [],
        resource: {
          entity: 'Note',
          validation: 'zod',
          tests: true,
          crud: true,
          adapter: 'memory',
          protected: true,
        },
      },
    },
    capabilities: { config: { provider: 'zod' }, auth: { provider: 'clerk' } },
    files: {},
    jobs: [],
    schedules: [],
    listeners: [],
    httpClients: [],
    websockets: [],
    mcpTools: [],
  })

  const composed = (): Manifest => {
    const base = manifestFor('node')
    const note = base.modules.notes as Manifest['modules'][string]
    return {
      ...base,
      modules: {
        notes: {
          ...note,
          resource: { ...(note.resource as NonNullable<typeof note.resource>), adapter: 'db' },
        },
      },
      capabilities: {
        config: { provider: 'zod' },
        auth: { provider: 'clerk' },
        db: { provider: 'drizzle-sqlite' },
        'rate-limit': { provider: 'memory' },
      },
    }
  }

  it('composes config fields, db adapter and protection byte-identical to biome format', async () => {
    const dir = await makeTempDir()
    await writeFile(
      join(dir, 'biome.json'),
      JSON.stringify({
        formatter: { indentStyle: 'space', indentWidth: 2, lineWidth: 100 },
        javascript: { formatter: { quoteStyle: 'single', semicolons: 'asNeeded' } },
        linter: { enabled: false },
        assist: { actions: { source: { organizeImports: 'on' } } },
      }),
    )
    const files = renderManifestFiles(composed())
    const config = files[CONFIG] as string
    for (const field of ['RATE_LIMIT_MAX', 'DATABASE_URL', 'CLERK_SECRET_KEY']) {
      expect(config).toContain(field)
    }
    expect(files['src/modules/notes/adapters/inbound/notes.controller.ts']).toContain(
      '.use(requireAuth)',
    )
    const targets: string[] = []
    for (const [index, [, contents]] of Object.entries(files)
      .filter(([path]) => path.endsWith('.ts'))
      .entries()) {
      const file = join(dir, `${index}.ts`)
      await writeFile(file, contents)
      targets.push(file)
    }

    await expect(run(biome, ['check', '--config-path', dir, ...targets])).resolves.toBeDefined()
  })

  it.each(runtimes)('are byte-identical to biome format (%s)', async (runtime) => {
    const dir = await makeTempDir()
    await writeFile(
      join(dir, 'biome.json'),
      JSON.stringify({
        formatter: { indentStyle: 'space', indentWidth: 2, lineWidth: 100 },
        javascript: { formatter: { quoteStyle: 'single', semicolons: 'asNeeded' } },
        linter: { enabled: false },
        assist: { actions: { source: { organizeImports: 'on' } } },
      }),
    )
    const manifest = manifestFor(runtime)
    const files = renderManifestFiles(manifest)
    const paths = [
      USER,
      CLERK,
      REQUIRE,
      ENV,
      CONFIG,
      REGISTRY,
      'src/modules/notes/adapters/inbound/notes.controller.ts',
      'src/modules/notes/adapters/inbound/notes.controller.test.ts',
    ]
    const targets: string[] = []
    for (const [index, path] of paths.entries()) {
      const file = join(dir, `${index}.ts`)
      await writeFile(file, files[path] as string)
      targets.push(file)
    }

    await expect(run(biome, ['check', '--config-path', dir, ...targets])).resolves.toBeDefined()
    expect(renderMiddlewareRegistry(manifest)).toContain('app.use(clerkAuth)')
  })
})

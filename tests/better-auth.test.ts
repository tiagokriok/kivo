import { execFile } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { capabilities } from '../packages/cli/src/capabilities.js'
import type { Manifest } from '../packages/cli/src/manifest.js'
import { renderManifestFiles } from '../packages/cli/src/render.js'
import { versions } from '../packages/cli/src/versions.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const run = promisify(execFile)
const makeTempDir = useTempDirs()
const biome = join(import.meta.dirname, '../node_modules/.bin/biome')

const MIDDLEWARE = 'src/shared/auth/better-auth.middleware.ts'
const SCHEMA = 'src/shared/auth/auth.schema.ts'
const CLERK = 'src/shared/auth/clerk-auth.middleware.ts'
const CONFIG = 'src/config.ts'
const REGISTRY = 'src/middleware.generated.ts'
const PRISMA_SCHEMA = 'prisma/schema.prisma'
const DRIZZLE_CONFIG = 'drizzle.config.ts'

type Runtime = 'node' | 'cloudflare-workers'
type DbProvider = 'drizzle-sqlite' | 'drizzle-postgres' | 'prisma' | 'drizzle-d1'

const variants = [
  { runtime: 'node', db: 'drizzle-sqlite' },
  { runtime: 'node', db: 'drizzle-postgres' },
  { runtime: 'node', db: 'prisma' },
  { runtime: 'cloudflare-workers', db: 'drizzle-d1' },
] as const satisfies { runtime: Runtime; db: DbProvider }[]

const label = ({ runtime, db }: (typeof variants)[number]) => `${db} on ${runtime}`

async function makeProject(runtime: Runtime = 'node') {
  const cwd = await makeTempDir()
  await runCli(
    ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', '--runtime', runtime],
    { cwd },
  )
  return join(cwd, 'my-api')
}

const kivo = (root: string, ...args: string[]) => runCli(['kivo', ...args], { cwd: root })
const read = (root: string, path: string) => readFile(join(root, path), 'utf8')
const manifestOf = async (root: string) => JSON.parse(await read(root, '.kivo/manifest.json'))
const exists = (root: string, path: string) =>
  read(root, path).then(
    () => true,
    () => false,
  )

async function withDb(runtime: Runtime, db: DbProvider) {
  const root = await makeProject(runtime)
  await kivo(root, 'add', 'config', '--provider', 'zod')
  const added = await kivo(root, 'add', 'db', '--provider', db)
  expect(added.code, added.stderr).toBe(0)
  return root
}

async function withBetterAuth(runtime: Runtime = 'node', db: DbProvider = 'drizzle-sqlite') {
  const root = await withDb(runtime, db)
  const added = await kivo(root, 'add', 'auth', '--provider', 'better-auth')
  expect(added.code, added.stderr).toBe(0)
  return root
}

describe('auth better-auth provider', () => {
  it('registers for both runtimes requiring config and db with pinned better-auth', () => {
    const provider = capabilities.auth?.providers['better-auth']

    expect(provider?.runtimes).toEqual(['cloudflare-workers', 'node'])
    expect(provider?.requires?.capabilities).toEqual(['config', 'db'])
    expect(provider?.dependencies).toEqual([`better-auth@${versions.betterAuth}`])
  })

  it('exits 2 without config', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'add', 'auth', '--provider', 'better-auth')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('auth requires config. Run: kivo add config --provider zod')
  })

  it('exits 2 with a hint without db', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'auth', '--provider', 'better-auth')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('auth requires db. Run: kivo add db')
    expect(await exists(root, MIDDLEWARE)).toBe(false)
  })

  it('still allows clerk without db', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'auth', '--provider', 'clerk')

    expect(result.code, result.stderr).toBe(0)
  })

  it.each(variants)(
    'adds middleware, env, config and registry route ($db on $runtime)',
    async ({ runtime, db }) => {
      const root = await withBetterAuth(runtime, db)

      expect((await manifestOf(root)).capabilities.auth).toEqual({ provider: 'better-auth' })
      expect(await exists(root, MIDDLEWARE)).toBe(true)
      expect(await read(root, 'src/env.ts')).toContain('Variables: { user: AuthUser | null }')
      const config = await read(root, CONFIG)
      for (const key of ['BETTER_AUTH_SECRET', 'BETTER_AUTH_URL', 'betterAuthSecret']) {
        expect(config).toContain(key)
      }
      expect(config).toContain('required in production')
      const registry = await read(root, REGISTRY)
      expect(registry).toContain('betterAuthSession')
      expect(registry).toContain('/api/auth/*')
    },
  )

  it.each(variants)(
    'covers the auth tables in migrations ($db on $runtime)',
    async ({ runtime, db }) => {
      const root = await withBetterAuth(runtime, db)

      if (db === 'prisma') {
        const schema = await read(root, PRISMA_SCHEMA)
        for (const model of ['User', 'Session', 'Account', 'Verification']) {
          expect(schema).toContain(`model ${model} {`)
        }
        expect(await exists(root, SCHEMA)).toBe(false)
        return
      }
      const schema = await read(root, SCHEMA)
      for (const table of ['user', 'session', 'account', 'verification']) {
        expect(schema).toMatch(new RegExp(`Table\\(\\s*'${table}'`))
      }
      expect(await read(root, DRIZZLE_CONFIG)).toContain(SCHEMA.replace('src/', './src/'))
    },
  )

  it('uses the pg dialect on postgres and sqlite elsewhere', async () => {
    const pg = await read(await withBetterAuth('node', 'drizzle-postgres'), SCHEMA)
    const d1 = await read(await withBetterAuth('cloudflare-workers', 'drizzle-d1'), SCHEMA)

    expect(pg).toContain('drizzle-orm/pg-core')
    expect(d1).toContain('drizzle-orm/sqlite-core')
  })

  it('keeps the drizzle config unchanged without better-auth', async () => {
    const root = await withDb('node', 'drizzle-sqlite')

    expect(await read(root, DRIZZLE_CONFIG)).not.toContain(SCHEMA.replace('src/', ''))
  })

  it('hints a pinned install and the migration', async () => {
    const root = await withDb('node', 'drizzle-sqlite')

    const result = await kivo(root, 'add', 'auth', '--provider', 'better-auth')

    expect(result.stdout).toContain(`add better-auth@${versions.betterAuth}`)
    expect(result.stdout).toMatch(/migrat/)
    expect(result.stdout).not.toContain('nodejs_compat')
  })

  it('hints nodejs_compat on workers', async () => {
    const root = await withDb('cloudflare-workers', 'drizzle-d1')

    const result = await kivo(root, 'add', 'auth', '--provider', 'better-auth')

    expect(result.stdout).toContain('nodejs_compat')
  })

  it('is a no-op on rerun', async () => {
    const root = await withBetterAuth()

    const result = await kivo(root, 'add', 'auth', '--provider', 'better-auth')

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).not.toMatch(/^(create|update|delete) /m)
  })

  it('swaps clerk to better-auth and back through the plan', async () => {
    const root = await withDb('node', 'drizzle-sqlite')
    await kivo(root, 'add', 'auth', '--provider', 'clerk')

    const toBetterAuth = await kivo(root, 'add', 'auth', '--provider', 'better-auth')

    expect(toBetterAuth.code, toBetterAuth.stderr).toBe(0)
    expect(toBetterAuth.stdout).toContain('swapped auth from clerk to better-auth')
    expect(toBetterAuth.stdout).toContain(`delete ${CLERK}`)
    expect(toBetterAuth.stdout).toContain(`create ${MIDDLEWARE}`)
    expect(await read(root, CONFIG)).not.toContain('CLERK')
    expect(await read(root, REGISTRY)).not.toContain('clerkAuth')

    const toClerk = await kivo(root, 'add', 'auth', '--provider', 'clerk')

    expect(toClerk.code, toClerk.stderr).toBe(0)
    expect(toClerk.stdout).toContain(`delete ${MIDDLEWARE}`)
    expect(toClerk.stdout).toContain(`delete ${SCHEMA}`)
    expect(toClerk.stdout).toMatch(/drop migration|leaves|left/)
    expect(await read(root, CONFIG)).not.toContain('BETTER_AUTH')
    const registry = await read(root, REGISTRY)
    expect(registry).not.toContain('/api/auth/*')
    expect(registry).toContain('clerkAuth')
    expect(await read(root, DRIZZLE_CONFIG)).not.toContain('auth.schema')
  })

  it('swaps better-auth to workos', async () => {
    const root = await withBetterAuth()

    const result = await kivo(root, 'add', 'auth', '--provider', 'workos')

    expect(result.code, result.stderr).toBe(0)
    expect(await exists(root, MIDDLEWARE)).toBe(false)
  })

  it('removes the prisma auth models when swapping away', async () => {
    const root = await withBetterAuth('node', 'prisma')

    const result = await kivo(root, 'add', 'auth', '--provider', 'clerk')

    expect(result.code, result.stderr).toBe(0)
    expect(await read(root, PRISMA_SCHEMA)).not.toContain('model User')
  })

  it('conflicts when the drizzle config was edited', async () => {
    const root = await withDb('node', 'drizzle-sqlite')
    await writeFile(join(root, DRIZZLE_CONFIG), `${await read(root, DRIZZLE_CONFIG)}// mine\n`)

    const result = await kivo(root, 'add', 'auth', '--provider', 'better-auth')

    expect(result.code).toBe(3)
    expect(await exists(root, MIDDLEWARE)).toBe(false)
  })

  it('set runtime warns about the db provider and keeps the middleware', async () => {
    const root = await withBetterAuth('cloudflare-workers', 'drizzle-d1')

    const result = await kivo(root, 'set', 'runtime', 'node', '--json')

    expect(result.code, result.stdout + result.stderr).toBe(0)
    expect(JSON.parse(result.stdout).warnings.join('\n')).toContain('drizzle-d1')
    expect(await exists(root, MIDDLEWARE)).toBe(true)
  })

  it('wraps protected resources', async () => {
    const root = await withBetterAuth()

    const result = await kivo(root, 'g', 'resource', 'notes', '--crud', '--protected')

    expect(result.code, result.stderr).toBe(0)
    const controller = await read(root, 'src/modules/notes/adapters/inbound/notes.controller.ts')
    expect(controller).toContain('.use(requireAuth)')
  })

  it('keeps db resources working next to the auth tables', async () => {
    const root = await withBetterAuth()

    const result = await kivo(root, 'g', 'resource', 'notes', '--crud', '--adapter', 'db')

    expect(result.code, result.stderr).toBe(0)
    expect(await read(root, DRIZZLE_CONFIG)).toContain('auth.schema')
  })

  it('adds prisma models for resources next to the auth models', async () => {
    const root = await withBetterAuth('node', 'prisma')

    const result = await kivo(root, 'g', 'resource', 'notes', '--crud', '--adapter', 'db')

    expect(result.code, result.stderr).toBe(0)
    const schema = await read(root, PRISMA_SCHEMA)
    expect(schema).toContain('model Notes {')
    expect(schema).toContain('model Session {')
  })

  it.each(variants)('renders byte-identical to biome format ($db on $runtime)', async (variant) => {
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
    const manifest: Manifest = {
      version: 1,
      runtime: variant.runtime,
      validation: 'zod',
      modules: {},
      capabilities: {
        config: { provider: 'zod' },
        db: { provider: variant.db },
        auth: { provider: 'better-auth' },
      },
      files: {},
      jobs: [],
      schedules: [],
      listeners: [],
      httpClients: [],
      websockets: [],
      mcpTools: [],
    }
    const files = renderManifestFiles(manifest)
    const targets: string[] = []
    const paths = [MIDDLEWARE, CONFIG, 'src/env.ts', REGISTRY, DRIZZLE_CONFIG, SCHEMA]
    for (const [index, path] of paths.entries()) {
      if (files[path] === undefined) continue
      const file = join(dir, `${label(variant).replaceAll(' ', '-')}-${index}.ts`)
      await writeFile(file, files[path])
      targets.push(file)
    }

    await expect(run(biome, ['check', '--config-path', dir, ...targets])).resolves.toBeDefined()
  })
})

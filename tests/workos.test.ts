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

const CLERK = 'src/shared/auth/clerk-auth.middleware.ts'
const WORKOS = 'src/shared/auth/workos-auth.middleware.ts'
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

async function withAuth(provider: string, ...flags: string[]) {
  const root = await makeProject(...flags)
  await kivo(root, 'add', 'config', '--provider', 'zod')
  const added = await kivo(root, 'add', 'auth', '--provider', provider)
  expect(added.code, added.stderr).toBe(0)
  return root
}

const runtimes = ['cloudflare-workers', 'node'] as const

describe('auth workos provider', () => {
  it('registers for both runtimes requiring config with pinned jose', () => {
    const workos = capabilities.auth?.providers.workos

    expect(workos?.runtimes).toEqual(['cloudflare-workers', 'node'])
    expect(workos?.requires?.capabilities).toEqual(['config'])
    expect(workos?.dependencies).toEqual([`jose@${versions.jose}`])
  })

  it('exits 2 without config', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'add', 'auth', '--provider', 'workos')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('auth requires config. Run: kivo add config --provider zod')
  })

  it.each(runtimes)('adds middleware, env and config keys (%s)', async (runtime) => {
    const root = await withAuth('workos', '--runtime', runtime)

    expect((await manifestOf(root)).capabilities.auth).toEqual({ provider: 'workos' })
    const middleware = await read(root, WORKOS)
    expect(middleware).toContain("from 'jose'")
    expect(middleware).toContain('export const workosAuth')
    expect(await read(root, 'src/env.ts')).toContain('Variables: { user: AuthUser | null }')
    const config = await read(root, CONFIG)
    for (const key of [
      'WORKOS_API_KEY',
      'WORKOS_CLIENT_ID',
      'WORKOS_JWKS_URL',
      'WORKOS_ISSUER',
      'workosClientId: env.WORKOS_CLIENT_ID',
    ]) {
      expect(config).toContain(key)
    }
    expect(config).toContain("env.APP_ENV !== 'production'")
    expect(config).not.toContain('CLERK')
  })

  it('hints a pinned install', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'auth', '--provider', 'workos')

    expect(result.stdout).toContain(`add jose@${versions.jose}`)
  })

  it('is a no-op on rerun', async () => {
    const root = await withAuth('workos')

    const result = await kivo(root, 'add', 'auth', '--provider', 'workos')

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).not.toMatch(/^(create|update|delete) /m)
  })

  it('swaps clerk to workos and back through the plan', async () => {
    const root = await withAuth('clerk')

    const toWorkos = await kivo(root, 'add', 'auth', '--provider', 'workos')

    expect(toWorkos.code, toWorkos.stderr).toBe(0)
    expect(toWorkos.stdout).toContain('swapped auth from clerk to workos')
    expect(toWorkos.stdout).toContain(`delete ${CLERK}`)
    expect(toWorkos.stdout).toContain(`create ${WORKOS}`)
    expect(await read(root, CONFIG)).not.toContain('CLERK')
    expect(await read(root, REGISTRY)).toContain('workosAuth')
    expect(await read(root, REGISTRY)).not.toContain('clerkAuth')

    const toClerk = await kivo(root, 'add', 'auth', '--provider', 'clerk')

    expect(toClerk.code, toClerk.stderr).toBe(0)
    expect(toClerk.stdout).toContain(`delete ${WORKOS}`)
    expect(await read(root, CONFIG)).not.toContain('WORKOS')
  })

  it.each(runtimes)('set runtime keeps the workos middleware consistent (%s)', async (from) => {
    const to = from === 'node' ? 'cloudflare-workers' : 'node'
    const root = await withAuth('workos', '--runtime', from)

    const result = await kivo(root, 'set', 'runtime', to)

    expect(result.code, result.stdout + result.stderr).toBe(0)
    expect(await read(root, WORKOS)).toContain('export const workosAuth')
  })

  it('wraps protected resources', async () => {
    const root = await withAuth('workos')

    const result = await kivo(root, 'g', 'resource', 'notes', '--crud', '--protected')

    expect(result.code, result.stderr).toBe(0)
    const controller = await read(root, 'src/modules/notes/adapters/inbound/notes.controller.ts')
    expect(controller).toContain('.use(requireAuth)')
  })

  it.each(runtimes)('renders byte-identical to biome format (%s)', async (runtime) => {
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
      runtime,
      validation: 'zod',
      modules: {},
      capabilities: { config: { provider: 'zod' }, auth: { provider: 'workos' } },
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
    for (const [index, path] of [WORKOS, CONFIG, 'src/env.ts', REGISTRY].entries()) {
      const file = join(dir, `${index}.ts`)
      await writeFile(file, files[path] as string)
      targets.push(file)
    }

    await expect(run(biome, ['check', '--config-path', dir, ...targets])).resolves.toBeDefined()
  })
})

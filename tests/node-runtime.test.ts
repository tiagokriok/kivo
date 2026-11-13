import { execFile } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { manifestSchema } from '../packages/cli/src/manifest.js'
import { renderStarter } from '../packages/cli/src/templates.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const run = promisify(execFile)
const makeTempDir = useTempDirs()
const biome = join(import.meta.dirname, '../node_modules/.bin/biome')
const createArgs = ['--yes', '--skip-install', '--skip-git']

const nodeManifest = {
  version: 1,
  runtime: 'node',
  validation: 'zod',
  capabilities: {},
  modules: {},
  files: {},
  jobs: [] as never[],
  schedules: [] as never[],
  listeners: [] as never[],
  httpClients: [] as never[],
  websockets: [] as never[],
  mcpTools: [] as never[],
} as const

async function create(extra: string[], options: { isTTY?: boolean; stdin?: Readable } = {}) {
  const cwd = await makeTempDir()
  const result = await runCli(['kivo', 'create', 'my-api', ...extra], { cwd, ...options })
  return { cwd, root: join(cwd, 'my-api'), result }
}

describe('manifest runtime', () => {
  it.each(['cloudflare-workers', 'node'])('accepts %s', (runtime) => {
    expect(manifestSchema.safeParse({ ...nodeManifest, runtime }).success).toBe(true)
  })

  it('rejects unknown runtimes', () => {
    expect(manifestSchema.safeParse({ ...nodeManifest, runtime: 'deno' }).success).toBe(false)
  })
})

describe('kivo create --runtime', () => {
  it('defaults to cloudflare-workers with --yes', async () => {
    const { root } = await create(createArgs)
    const manifest = JSON.parse(await readFile(join(root, '.kivo/manifest.json'), 'utf8'))

    expect(manifest.runtime).toBe('cloudflare-workers')
  })

  it('rejects an unknown runtime', async () => {
    const { result } = await create([...createArgs, '--runtime', 'deno'])

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('invalid --runtime "deno"')
  })

  it('scaffolds the node preset', async () => {
    const { root, result } = await create([...createArgs, '--runtime', 'node'])
    expect(result.code).toBe(0)
    const read = (file: string) => readFile(join(root, file), 'utf8')
    const pkg = JSON.parse(await read('package.json'))
    const manifest = JSON.parse(await read('.kivo/manifest.json'))

    expect(manifest.runtime).toBe('node')
    expect(pkg.scripts).toMatchObject({
      dev: 'tsx watch src/index.ts',
      build:
        'esbuild src/index.ts --bundle --platform=node --format=esm --packages=external --outfile=dist/index.js',
      start: 'node dist/index.js',
    })
    expect(pkg.type).toBe('module')
    expect(pkg.devDependencies.esbuild).toBeDefined()
    expect(await read('src/middleware.generated.ts')).toContain('applyMiddleware')
    await expect(read('tsconfig.build.json')).rejects.toThrow()
    expect(pkg.dependencies['@hono/node-server']).toBeDefined()
    expect(pkg.devDependencies.tsx).toBeDefined()
    expect(pkg.devDependencies.wrangler).toBeUndefined()
    expect(pkg.devDependencies['@cloudflare/workers-types']).toBeUndefined()
    await expect(read('wrangler.jsonc')).rejects.toThrow()
    await expect(read('worker-configuration.d.ts')).rejects.toThrow()
    expect(await read('src/index.ts')).toContain('@hono/node-server')
    expect(await read('src/env.ts')).not.toContain('CloudflareBindings')
    expect(await read('.gitignore')).not.toContain('wrangler')
  })

  it('excludes dist from biome so it works without git', async () => {
    const { root } = await create([...createArgs, '--runtime', 'node'])
    const biomeConfig = JSON.parse(await readFile(join(root, 'biome.json'), 'utf8'))

    expect(biomeConfig.files.includes).toContain('!dist')
  })

  it('prompts for runtime', async () => {
    const { root, result } = await create(['--skip-install', '--skip-git'], {
      isTTY: true,
      stdin: Readable.from(['pnpm\n', 'zod\n', 'node\n']),
    })

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('Runtime')
    const manifest = JSON.parse(await readFile(join(root, '.kivo/manifest.json'), 'utf8'))
    expect(manifest.runtime).toBe('node')
  })

  it('works through create-kivo', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(['create-kivo', 'my-api', ...createArgs, '--runtime', 'node'], {
      cwd,
    })

    expect(result.code).toBe(0)
    const manifest = JSON.parse(await readFile(join(cwd, 'my-api/.kivo/manifest.json'), 'utf8'))
    expect(manifest.runtime).toBe('node')
  })
})

describe('node preset generation', () => {
  it('g module and controller work and stay runtime agnostic', async () => {
    const { root } = await create([...createArgs, '--runtime', 'node'])
    for (const args of [
      ['g', 'module', 'users'],
      ['g', 'controller', 'users'],
    ]) {
      expect((await runCli(['kivo', ...args], { cwd: root })).code).toBe(0)
    }
    const controller = await readFile(
      join(root, 'src/modules/users/adapters/inbound/users.controller.ts'),
      'utf8',
    )
    const registry = await readFile(join(root, 'src/modules.generated.ts'), 'utf8')

    expect(controller + registry).not.toMatch(/cloudflare/i)
    const manifest = JSON.parse(await readFile(join(root, '.kivo/manifest.json'), 'utf8'))
    expect(manifest.runtime).toBe('node')
  })
})

describe('node templates formatting', () => {
  it('are byte-identical to biome format', async () => {
    const dir = await makeTempDir()
    const files = renderStarter({ name: 'my-api', manifest: { ...nodeManifest } })
    for (const [path, contents] of Object.entries(files)) {
      if (!/\.(ts|json)$/.test(path) || path.startsWith('.kivo')) continue
      await mkdir(dirname(join(dir, path)), { recursive: true })
      await writeFile(join(dir, path), contents)
    }

    await expect(
      run(biome, ['format', '--vcs-enabled=false', '--config-path', dir, dir]),
    ).resolves.toBeDefined()
  })
})

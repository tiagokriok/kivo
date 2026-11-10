import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { CapabilityRegistry } from '../packages/cli/src/capabilities.js'
import { manifestSchema } from '../packages/cli/src/manifest.js'
import { hashContents } from '../packages/cli/src/render.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const makeTempDir = useTempDirs()

async function makeProject(runtime: 'cloudflare-workers' | 'node' = 'cloudflare-workers') {
  const cwd = await makeTempDir()
  await runCli(
    ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', '--runtime', runtime],
    { cwd },
  )
  return join(cwd, 'my-api')
}

const kivo = (root: string, args: string[], capabilities?: CapabilityRegistry) =>
  runCli(['kivo', ...args], { cwd: root, capabilities })
const read = (root: string, path: string) => readFile(join(root, path), 'utf8')
const manifestOf = async (root: string) => JSON.parse(await read(root, '.kivo/manifest.json'))

const legacyIndex = "import { app } from './app'\n\nexport default app\n"

async function downgradeToV03(root: string) {
  const manifest = await manifestOf(root)
  manifest.jobs = undefined
  manifest.schedules = undefined
  manifest.listeners = undefined
  delete manifest.files['src/index.ts']
  delete manifest.files['src/handlers.generated.ts']
  await writeFile(join(root, '.kivo/manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  await writeFile(join(root, 'src/index.ts'), legacyIndex)
  await rm(join(root, 'src/handlers.generated.ts'))
}

const asyncRegistry: CapabilityRegistry = {
  jobs: {
    providers: {
      demo: {
        runtimes: ['cloudflare-workers', 'node'],
        dependencies: [],
        entryHandlers: () => [
          {
            handler: 'queue',
            imports: ["import { queueHandler } from './queue-demo'"],
            expression: 'queueHandler',
          },
          {
            handler: 'scheduled',
            imports: ["import { scheduledHandler } from './scheduled-demo'"],
            expression: 'scheduledHandler',
          },
        ],
      },
    },
  },
}

describe('manifest collections', () => {
  it('parses a v0.3 manifest with empty jobs, schedules and listeners', () => {
    const parsed = manifestSchema.parse({
      version: 1,
      runtime: 'node',
      validation: 'zod',
      modules: {},
      capabilities: {},
      files: {},
    })

    expect(parsed.jobs).toEqual([])
    expect(parsed.schedules).toEqual([])
    expect(parsed.listeners).toEqual([])
  })

  it('records empty collections for new projects', async () => {
    const root = await makeProject()

    const manifest = await manifestOf(root)

    expect(manifest.jobs).toEqual([])
    expect(manifest.schedules).toEqual([])
    expect(manifest.listeners).toEqual([])
  })
})

describe('workers entry handlers', () => {
  it('renders the managed handlers and entry, both tracked', async () => {
    const root = await makeProject()

    await read(root, 'src/handlers.generated.ts')
    const manifest = await manifestOf(root)
    expect(manifest.files['src/handlers.generated.ts']).toBeDefined()
    expect(manifest.files['src/index.ts']).toBeDefined()
  })

  it('does not render handlers for node', async () => {
    const root = await makeProject('node')

    await expect(read(root, 'src/handlers.generated.ts')).rejects.toThrow()
  })

  it('contributed handlers change the module and rerun is a no-op', async () => {
    const root = await makeProject()
    const before = await read(root, 'src/handlers.generated.ts')

    const added = await kivo(root, ['add', 'jobs', '--provider', 'demo'], asyncRegistry)
    const rerun = await kivo(root, ['add', 'jobs', '--provider', 'demo'], asyncRegistry)

    expect(added.code, added.stderr).toBe(0)
    expect(await read(root, 'src/handlers.generated.ts')).not.toBe(before)
    expect(rerun.code, rerun.stderr).toBe(0)
    expect(rerun.stdout).not.toContain('update')
  })

  it('migrates a recorded legacy entry through the plan', async () => {
    const root = await makeProject()
    const fresh = await read(root, 'src/index.ts')
    await downgradeToV03(root)
    const manifest = await manifestOf(root)
    manifest.files['src/index.ts'] = hashContents(legacyIndex)
    await writeFile(join(root, '.kivo/manifest.json'), JSON.stringify(manifest))

    const result = await kivo(root, ['g', 'module', 'users'])

    expect(result.code, result.stdout + result.stderr).toBe(0)
    expect(await read(root, 'src/index.ts')).toBe(fresh)
    await read(root, 'src/handlers.generated.ts')
  })

  it('migrates a v0.3 project through the plan', async () => {
    const root = await makeProject()
    const fresh = await read(root, 'src/index.ts')
    await downgradeToV03(root)

    const result = await kivo(root, ['g', 'module', 'users'])

    expect(result.code, result.stderr).toBe(0)
    expect(await read(root, 'src/index.ts')).toBe(fresh)
    await read(root, 'src/handlers.generated.ts')
    const manifest = await manifestOf(root)
    expect(manifest.files['src/index.ts']).toBeDefined()
    expect(manifest.files['src/handlers.generated.ts']).toBeDefined()
  })

  it('adopts a v0.3 entry that only differs by formatting', async () => {
    const root = await makeProject()
    const fresh = await read(root, 'src/index.ts')
    await downgradeToV03(root)
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ devDependencies: { '@biomejs/biome': '*' } }),
    )
    await writeFile(join(root, 'biome.json'), '{}')
    await mkdir(join(root, 'node_modules/.bin'), { recursive: true })
    await writeFile(join(root, 'node_modules/.bin/biome'), '')
    await writeFile(
      join(root, 'src/index.ts'),
      'import { app } from "./app"\n\nexport default app\n',
    )
    const exec = (cmd: string, _args: string[], _cwd: string, input?: string) =>
      cmd.endsWith('biome') ? { code: 0, stdout: (input ?? '').replaceAll("'", '"') } : undefined

    const result = await runCli(['kivo', 'g', 'module', 'users'], { cwd: root, exec })

    expect(result.code, result.stdout + result.stderr).toBe(0)
    expect(await read(root, 'src/index.ts')).toBe(fresh.replaceAll("'", '"'))
  })

  it('conflicts on an edited entry file of a v0.3 project', async () => {
    const root = await makeProject()
    await downgradeToV03(root)
    await writeFile(join(root, 'src/index.ts'), 'export { app as default } from "./app"\n')

    const result = await kivo(root, ['g', 'module', 'users'])

    expect(result.code).not.toBe(0)
    expect(result.stdout).toContain('conflict src/index.ts')
    expect(await read(root, 'src/index.ts')).toBe('export { app as default } from "./app"\n')
  })

  it('removes handlers when switching to node', async () => {
    const root = await makeProject()

    const result = await kivo(root, ['set', 'runtime', 'node'])

    expect(result.code, result.stderr).toBe(0)
    await expect(read(root, 'src/handlers.generated.ts')).rejects.toThrow()
    expect((await manifestOf(root)).files['src/handlers.generated.ts']).toBeUndefined()
  })
})

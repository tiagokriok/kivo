import { execFile } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { capabilities } from '../packages/cli/src/capabilities.js'
import type { Manifest } from '../packages/cli/src/manifest.js'
import { renderManifestFiles } from '../packages/cli/src/render.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const run = promisify(execFile)
const makeTempDir = useTempDirs()
const biome = join(import.meta.dirname, '../node_modules/.bin/biome')

const PATHS = [
  'src/shared/resilience/errors.ts',
  'src/shared/resilience/retry.ts',
  'src/shared/resilience/timeout.ts',
  'src/shared/resilience/circuit-breaker.ts',
  'src/shared/resilience/index.ts',
  'src/shared/resilience/resilience.test.ts',
]

const manifestFor = (runtime: Manifest['runtime'], installed = true): Manifest => ({
  version: 1,
  runtime,
  validation: 'zod',
  modules: {},
  capabilities: installed ? { resilience: { provider: 'native' } } : {},
  jobs: [],
  schedules: [],
  listeners: [],
  httpClients: [],
  websockets: [],
  mcpTools: [],
  files: {},
})

const biomeConfig = JSON.stringify({
  formatter: { indentStyle: 'space', indentWidth: 2, lineWidth: 100 },
  javascript: { formatter: { quoteStyle: 'single', semicolons: 'asNeeded' } },
  linter: { enabled: false },
  assist: { actions: { source: { organizeImports: 'on' } } },
})

async function makeProject(...flags: string[]) {
  const cwd = await makeTempDir()
  await runCli(['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', ...flags], {
    cwd,
  })
  return join(cwd, 'my-api')
}

const kivo = (root: string, ...args: string[]) => runCli(['kivo', ...args], { cwd: root })
const readManifest = async (root: string) =>
  JSON.parse(await readFile(join(root, '.kivo/manifest.json'), 'utf8'))

describe('resilience capability', () => {
  it('is registered with a native provider, no dependencies, no requirements', () => {
    const provider = capabilities.resilience?.providers.native

    expect(provider?.runtimes).toEqual(['cloudflare-workers', 'node'])
    expect(provider?.dependencies).toEqual([])
    expect(provider?.requires).toBeUndefined()
  })

  it.each(['cloudflare-workers', 'node'] as const)('renders managed files on %s', (runtime) => {
    expect(Object.keys(renderManifestFiles(manifestFor(runtime)))).toEqual(
      expect.arrayContaining(PATHS),
    )
  })

  it('renders nothing when not installed', () => {
    const files = renderManifestFiles(manifestFor('node', false))

    for (const path of PATHS) expect(Object.keys(files)).not.toContain(path)
  })

  it.each(['cloudflare-workers', 'node'] as const)(
    'rendered files are byte-identical to biome format: %s',
    async (runtime) => {
      const dir = await makeTempDir()
      await writeFile(join(dir, 'biome.json'), biomeConfig)
      const files = renderManifestFiles(manifestFor(runtime))
      const written: string[] = []
      for (const [index, path] of PATHS.entries()) {
        const file = join(dir, `${index}.ts`)
        await writeFile(file, files[path] as string)
        written.push(file)
      }

      await expect(run(biome, ['check', '--config-path', dir, ...written])).resolves.toBeDefined()
    },
  )
})

describe.each(['cloudflare-workers', 'node'] as const)('kivo add resilience (%s)', (runtime) => {
  const create = () => makeProject(...(runtime === 'node' ? ['--runtime', 'node'] : []))

  it('dry-run plans the files and writes nothing', async () => {
    const root = await create()

    const result = await kivo(root, 'add', 'resilience', '--provider', 'native', '--dry-run')

    expect(result.code, result.stderr).toBe(0)
    for (const path of PATHS) expect(result.stdout).toContain(`create ${path}`)
    expect((await readManifest(root)).capabilities.resilience).toBeUndefined()
  })

  it('creates the files, records the capability and adds no dependency', async () => {
    const root = await create()
    const before = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))

    const result = await kivo(root, 'add', 'resilience', '--provider', 'native')

    expect(result.code, result.stderr).toBe(0)
    for (const path of PATHS) expect(await readFile(join(root, path), 'utf8')).toBeTruthy()
    expect((await readManifest(root)).capabilities.resilience).toEqual({ provider: 'native' })
    const after = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
    expect(after.dependencies).toEqual(before.dependencies)
  })

  it('does not require config', async () => {
    const root = await create()

    const result = await kivo(root, 'add', 'resilience', '--provider', 'native')

    expect((await readManifest(root)).capabilities.config).toBeUndefined()
    expect(result.code).toBe(0)
  })

  it('rerun changes nothing', async () => {
    const root = await create()
    await kivo(root, 'add', 'resilience', '--provider', 'native')

    const rerun = await kivo(root, 'add', 'resilience', '--provider', 'native')

    expect(rerun.code).toBe(0)
    expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)
  })

  it('rejects an unknown provider with exit 2', async () => {
    const root = await create()

    const result = await kivo(root, 'add', 'resilience', '--provider', 'nope')

    expect(result.code).toBe(2)
  })

  it('prints the per-process state hint', async () => {
    const root = await create()

    const result = await kivo(root, 'add', 'resilience', '--provider', 'native')

    expect(result.stdout).toMatch(/resilience:/)
  })
})

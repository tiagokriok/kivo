import { execFile } from 'node:child_process'
import { access, readFile, writeFile } from 'node:fs/promises'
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

const PORT = 'src/shared/ports/storage.port.ts'
const R2_ADAPTER = 'src/shared/adapters/r2-storage.adapter.ts'
const R2_ADAPTER_TEST = 'src/shared/adapters/r2-storage.adapter.test.ts'
const S3_ADAPTER = 'src/shared/adapters/s3-storage.adapter.ts'
const CONFIG = 'src/config.ts'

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
const exists = (root: string, path: string) =>
  access(join(root, path)).then(
    () => true,
    () => false,
  )

async function withR2(...flags: string[]) {
  const root = await makeProject(...flags)
  await kivo(root, 'add', 'config', '--provider', 'zod')
  const added = await kivo(root, 'add', 'storage', '--provider', 'r2-binding')
  expect(added.code, added.stderr).toBe(0)
  return root
}

describe('storage r2-binding provider', () => {
  it('registers for workers only, requires config, adds miniflare for tests', () => {
    const r2 = capabilities.storage?.providers['r2-binding']

    expect(r2?.runtimes).toEqual(['cloudflare-workers'])
    expect(r2?.requires?.capabilities).toEqual(['config'])
    expect(r2?.dependencies).toEqual([])
    expect(r2?.devDependencies).toEqual([`miniflare@${versions.miniflare}`])
  })

  it('exits 2 without config', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'add', 'storage', '--provider', 'r2-binding')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('storage requires config. Run: kivo add config --provider zod')
  })

  it('is refused on node', async () => {
    const root = await makeProject('--runtime', 'node')
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'storage', '--provider', 'r2-binding')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain(
      'provider "r2-binding" for storage is not supported on runtime node',
    )
  })

  it('adds port, adapter and test and records the provider', async () => {
    const root = await withR2()

    expect((await manifestOf(root)).capabilities.storage).toEqual({ provider: 'r2-binding' })
    for (const path of [PORT, R2_ADAPTER, R2_ADAPTER_TEST]) {
      expect(await exists(root, path), path).toBe(true)
    }
    expect(await exists(root, S3_ADAPTER)).toBe(false)
  })

  it('hints the wrangler binding and a pinned miniflare install', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'storage', '--provider', 'r2-binding')

    expect(result.stdout).toContain(`add -D miniflare@${versions.miniflare}`)
    expect(result.stdout).toContain('"r2_buckets"')
    expect(result.stdout).toContain('R2_BINDING')
    expect(result.stdout).toContain('wrangler r2 bucket create')
  })

  it('is a no-op on rerun', async () => {
    const root = await withR2()

    const result = await kivo(root, 'add', 'storage', '--provider', 'r2-binding')

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).not.toMatch(/^(create|update|delete) /m)
  })

  it('config takes the binding name and no access keys', async () => {
    const root = await withR2()

    const config = await read(root, CONFIG)

    expect(config).toContain('R2_BINDING')
    expect(config).toContain('r2Binding: env.R2_BINDING')
    expect(config).not.toContain('S3_')
  })

  it('swaps s3 to r2-binding and back through the plan', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')
    await kivo(root, 'add', 'storage', '--provider', 's3')

    const toR2 = await kivo(root, 'add', 'storage', '--provider', 'r2-binding')

    expect(toR2.code, toR2.stderr).toBe(0)
    expect(toR2.stdout).toContain('swapped storage from s3 to r2-binding')
    expect(await exists(root, S3_ADAPTER)).toBe(false)
    expect(await exists(root, R2_ADAPTER)).toBe(true)
    expect(await read(root, CONFIG)).not.toContain('S3_BUCKET')
    expect(await read(root, CONFIG)).toContain('R2_BINDING')

    const toS3 = await kivo(root, 'add', 'storage', '--provider', 's3')

    expect(toS3.code, toS3.stderr).toBe(0)
    expect(await exists(root, S3_ADAPTER)).toBe(true)
    expect(await exists(root, R2_ADAPTER)).toBe(false)
    expect(await read(root, CONFIG)).not.toContain('R2_BINDING')
  })

  it('set runtime node warns and suggests s3', async () => {
    const root = await withR2()

    const result = await kivo(root, 'set', 'runtime', 'node')

    expect(result.code, result.stderr).toBe(0)
    expect(result.stderr).toContain(
      'warning: storage provider "r2-binding" does not support node. Switch with: kivo add storage --provider fs',
    )
  })

  it('renders byte-identical to biome format', async () => {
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
      runtime: 'cloudflare-workers',
      validation: 'zod',
      modules: {},
      capabilities: { config: { provider: 'zod' }, storage: { provider: 'r2-binding' } },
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
    for (const [index, path] of [PORT, R2_ADAPTER, R2_ADAPTER_TEST, CONFIG].entries()) {
      const file = join(dir, `${index}.ts`)
      await writeFile(file, files[path] as string)
      targets.push(file)
    }

    await expect(run(biome, ['check', '--config-path', dir, ...targets])).resolves.toBeDefined()
  })
})

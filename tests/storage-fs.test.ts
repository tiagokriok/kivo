import { execFile } from 'node:child_process'
import { access, readFile, writeFile } from 'node:fs/promises'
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

const PORT = 'src/shared/ports/storage.port.ts'
const FS_ADAPTER = 'src/shared/adapters/fs-storage.adapter.ts'
const FS_ADAPTER_TEST = 'src/shared/adapters/fs-storage.adapter.test.ts'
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

async function withFs() {
  const root = await makeProject('--runtime', 'node')
  await kivo(root, 'add', 'config', '--provider', 'zod')
  const added = await kivo(root, 'add', 'storage', '--provider', 'fs')
  expect(added.code, added.stderr).toBe(0)
  return root
}

describe('storage fs provider', () => {
  it('registers for node only, requires config, no dependencies', () => {
    const fs = capabilities.storage?.providers.fs

    expect(fs?.runtimes).toEqual(['node'])
    expect(fs?.requires?.capabilities).toEqual(['config'])
    expect(fs?.dependencies).toEqual([])
  })

  it('exits 2 without config', async () => {
    const root = await makeProject('--runtime', 'node')

    const result = await kivo(root, 'add', 'storage', '--provider', 'fs')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('storage requires config. Run: kivo add config --provider zod')
  })

  it('is refused on workers', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'storage', '--provider', 'fs')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain(
      'provider "fs" for storage is not supported on runtime cloudflare-workers',
    )
  })

  it('adds port, adapter and test and records the provider', async () => {
    const root = await withFs()

    expect((await manifestOf(root)).capabilities.storage).toEqual({ provider: 'fs' })
    for (const path of [PORT, FS_ADAPTER, FS_ADAPTER_TEST]) {
      expect(await exists(root, path), path).toBe(true)
    }
    expect(await exists(root, S3_ADAPTER)).toBe(false)
  })

  it('is a no-op on rerun', async () => {
    const root = await withFs()

    const result = await kivo(root, 'add', 'storage', '--provider', 'fs')

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).not.toMatch(/^(create|update|delete) /m)
  })

  it('config takes STORAGE_DIR and no S3 keys', async () => {
    const root = await withFs()

    const config = await read(root, CONFIG)

    expect(config).toContain('STORAGE_DIR')
    expect(config).toContain('storageDir')
    expect(config).not.toContain('S3_')
  })

  it('hints STORAGE_DIR and the unsupported signedUrl', async () => {
    const root = await makeProject('--runtime', 'node')
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'storage', '--provider', 'fs')

    expect(result.stdout).toContain('STORAGE_DIR')
    expect(result.stdout).toContain('signedUrl')
  })

  it('swaps s3 to fs and back through the plan', async () => {
    const root = await makeProject('--runtime', 'node')
    await kivo(root, 'add', 'config', '--provider', 'zod')
    await kivo(root, 'add', 'storage', '--provider', 's3')

    const toFs = await kivo(root, 'add', 'storage', '--provider', 'fs')

    expect(toFs.code, toFs.stderr).toBe(0)
    expect(toFs.stdout).toContain('swapped storage from s3 to fs')
    expect(await exists(root, S3_ADAPTER)).toBe(false)
    expect(await exists(root, FS_ADAPTER)).toBe(true)
    expect(await read(root, CONFIG)).not.toContain('S3_BUCKET')
    expect(await read(root, CONFIG)).toContain('STORAGE_DIR')

    const toS3 = await kivo(root, 'add', 'storage', '--provider', 's3')

    expect(toS3.code, toS3.stderr).toBe(0)
    expect(await exists(root, S3_ADAPTER)).toBe(true)
    expect(await exists(root, FS_ADAPTER)).toBe(false)
    expect(await read(root, CONFIG)).not.toContain('STORAGE_DIR')
  })

  it('set runtime workers warns and suggests s3', async () => {
    const root = await withFs()

    const result = await kivo(root, 'set', 'runtime', 'cloudflare-workers')

    expect(result.code, result.stderr).toBe(0)
    expect(result.stderr).toContain(
      'warning: storage provider "fs" does not support cloudflare-workers. Switch with: kivo add storage --provider s3',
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
      runtime: 'node',
      validation: 'zod',
      modules: {},
      capabilities: { config: { provider: 'zod' }, storage: { provider: 'fs' } },
      files: {},
      jobs: [],
      schedules: [],
      listeners: [],
    }
    const files = renderManifestFiles(manifest)
    const targets: string[] = []
    for (const [index, path] of [PORT, FS_ADAPTER, FS_ADAPTER_TEST, CONFIG].entries()) {
      const file = join(dir, `${index}.ts`)
      await writeFile(file, files[path] as string)
      targets.push(file)
    }

    await expect(run(biome, ['check', '--config-path', dir, ...targets])).resolves.toBeDefined()
  })
})

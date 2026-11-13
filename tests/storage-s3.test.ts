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
const ADAPTER = 'src/shared/adapters/s3-storage.adapter.ts'
const ADAPTER_TEST = 'src/shared/adapters/s3-storage.adapter.test.ts'
const CONFIG = 'src/config.ts'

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

async function withStorage(...flags: string[]) {
  const root = await makeProject(...flags)
  await kivo(root, 'add', 'config', '--provider', 'zod')
  const added = await kivo(root, 'add', 'storage', '--provider', 's3')
  expect(added.code, added.stderr).toBe(0)
  return root
}

const runtimes = ['cloudflare-workers', 'node'] as const

describe('storage s3 provider', () => {
  it('registers for both runtimes requiring config with pinned aws4fetch', () => {
    const s3 = capabilities.storage?.providers.s3

    expect(s3?.runtimes).toEqual(['cloudflare-workers', 'node'])
    expect(s3?.requires?.capabilities).toEqual(['config'])
    expect(s3?.dependencies).toEqual([`aws4fetch@${versions.aws4fetch}`])
  })

  it('exits 2 without config', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'add', 'storage', '--provider', 's3')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('storage requires config. Run: kivo add config --provider zod')
  })

  it('exits 2 for an unknown provider', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'storage', '--provider', 'nope')

    expect(result.code).toBe(2)
  })

  it.each(runtimes)('adds port, adapter and test files (%s)', async (runtime) => {
    const root = await withStorage('--runtime', runtime)

    expect((await manifestOf(root)).capabilities.storage).toEqual({ provider: 's3' })
    for (const path of [PORT, ADAPTER, ADAPTER_TEST]) {
      await expect(access(join(root, path))).resolves.toBeUndefined()
    }
  })

  it('hints a pinned install and the settings', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'storage', '--provider', 's3')

    expect(result.stdout).toContain(`add aws4fetch@${versions.aws4fetch}`)
    expect(result.stdout).toContain('S3_BUCKET')
  })

  it('is a no-op on rerun', async () => {
    const root = await withStorage()

    const result = await kivo(root, 'add', 'storage', '--provider', 's3')

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).not.toMatch(/^(create|update|delete) /m)
  })

  it.each(runtimes)('set runtime keeps the adapter consistent (%s)', async (from) => {
    const to = from === 'node' ? 'cloudflare-workers' : 'node'
    const root = await withStorage('--runtime', from)

    const result = await kivo(root, 'set', 'runtime', to)

    expect(result.code, result.stdout + result.stderr).toBe(0)
    await expect(access(join(root, ADAPTER))).resolves.toBeUndefined()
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
      capabilities: { config: { provider: 'zod' }, storage: { provider: 's3' } },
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
    for (const [index, path] of [PORT, ADAPTER, ADAPTER_TEST, CONFIG].entries()) {
      const file = join(dir, `${index}.ts`)
      await writeFile(file, files[path] as string)
      targets.push(file)
    }

    await expect(run(biome, ['check', '--config-path', dir, ...targets])).resolves.toBeDefined()
  })
})

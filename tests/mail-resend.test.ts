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

const PORT = 'src/shared/ports/mail.port.ts'
const ADAPTER = 'src/shared/adapters/resend-mail.adapter.ts'
const ADAPTER_TEST = 'src/shared/adapters/resend-mail.adapter.test.ts'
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
const read = (root: string, path: string) => readFile(join(root, path), 'utf8')

async function withMail(...flags: string[]) {
  const root = await makeProject(...flags)
  await kivo(root, 'add', 'config', '--provider', 'zod')
  const added = await kivo(root, 'add', 'mail', '--provider', 'resend')
  expect(added.code, added.stderr).toBe(0)
  return root
}

const runtimes = ['cloudflare-workers', 'node'] as const

describe('mail resend provider', () => {
  it('registers for both runtimes requiring config without dependencies', () => {
    const resend = capabilities.mail?.providers.resend

    expect(resend?.runtimes).toEqual(['cloudflare-workers', 'node'])
    expect(resend?.requires?.capabilities).toEqual(['config'])
    expect(resend?.dependencies).toEqual([])
  })

  it('exits 2 without config', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'add', 'mail', '--provider', 'resend')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('mail requires config. Run: kivo add config --provider zod')
  })

  it.each(runtimes)('adds port, adapter and config keys (%s)', async (runtime) => {
    const root = await withMail('--runtime', runtime)

    expect((await manifestOf(root)).capabilities.mail).toEqual({ provider: 'resend' })
    await expect(access(join(root, PORT))).resolves.toBeUndefined()
    await expect(access(join(root, ADAPTER))).resolves.toBeUndefined()
    await expect(access(join(root, ADAPTER_TEST))).resolves.toBeUndefined()
    const config = await read(root, CONFIG)
    for (const key of ['RESEND_API_KEY', 'MAIL_FROM']) expect(config).toContain(key)
  })

  it('is a no-op on rerun', async () => {
    const root = await withMail()

    const result = await kivo(root, 'add', 'mail', '--provider', 'resend')

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).not.toMatch(/^(create|update|delete) /m)
  })

  it('rejects unknown providers', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'mail', '--provider', 'smtp')

    expect(result.code).toBe(2)
  })

  it.each(runtimes)('set runtime keeps mail consistent (%s)', async (from) => {
    const to = from === 'node' ? 'cloudflare-workers' : 'node'
    const root = await withMail('--runtime', from)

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
      capabilities: { config: { provider: 'zod' }, mail: { provider: 'resend' } },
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
    for (const [index, path] of [PORT, ADAPTER, CONFIG].entries()) {
      const file = join(dir, `${index}.ts`)
      await writeFile(file, files[path] as string)
      targets.push(file)
    }

    await expect(run(biome, ['check', '--config-path', dir, ...targets])).resolves.toBeDefined()
  })
})

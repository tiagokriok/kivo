import { execFile } from 'node:child_process'
import { access, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import type { Manifest } from '../packages/cli/src/manifest.js'
import { renderManifestFiles } from '../packages/cli/src/render.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const run = promisify(execFile)
const makeTempDir = useTempDirs()
const biome = join(import.meta.dirname, '../node_modules/.bin/biome')

const MAIL_CLIENT = 'src/shared/mail/client.ts'
const STORAGE_CLIENT = 'src/shared/storage/client.ts'

const manifestFor = (
  runtime: Manifest['runtime'],
  capability: 'mail' | 'storage',
  provider: string,
): Manifest => ({
  version: 1,
  runtime,
  validation: 'zod',
  modules: {},
  capabilities: { config: { provider: 'zod' }, [capability]: { provider } },
  jobs: [],
  schedules: [],
  listeners: [],
  httpClients: [],
  websockets: [],
  mcpTools: [],
  files: {},
})

const cases = [
  ['mail', 'resend', 'node', MAIL_CLIENT],
  ['mail', 'resend', 'cloudflare-workers', MAIL_CLIENT],
  ['mail', 'smtp', 'node', MAIL_CLIENT],
  ['storage', 's3', 'node', STORAGE_CLIENT],
  ['storage', 's3', 'cloudflare-workers', STORAGE_CLIENT],
  ['storage', 'r2-binding', 'cloudflare-workers', STORAGE_CLIENT],
  ['storage', 'fs', 'node', STORAGE_CLIENT],
] as const

const swaps = [
  ['mail', 'node', 'resend', 'smtp', MAIL_CLIENT],
  ['storage', 'node', 's3', 'fs', STORAGE_CLIENT],
  ['storage', 'cloudflare-workers', 's3', 'r2-binding', STORAGE_CLIENT],
] as const

async function makeProject(...flags: string[]) {
  const cwd = await makeTempDir()
  await runCli(['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', ...flags], {
    cwd,
  })
  return join(cwd, 'my-api')
}

const kivo = (root: string, ...args: string[]) => runCli(['kivo', ...args], { cwd: root })
const exists = (root: string, path: string) =>
  access(join(root, path)).then(
    () => true,
    () => false,
  )

describe('managed mail and storage clients', () => {
  it.each(cases)('%s %s on %s renders the client', (capability, provider, runtime, client) => {
    const files = renderManifestFiles(manifestFor(runtime, capability, provider))

    expect(Object.keys(files)).toContain(client)
  })

  it.each(cases)(
    '%s %s on %s client is biome formatted',
    async (capability, provider, runtime, client) => {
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
      const file = join(dir, 'client.ts')
      const files = renderManifestFiles(manifestFor(runtime, capability, provider))
      await writeFile(file, files[client] as string)

      await expect(run(biome, ['check', '--config-path', dir, file])).resolves.toBeDefined()
    },
  )

  it.each(swaps)(
    '%s on %s swaps %s <-> %s keeping the client',
    async (capability, runtime, a, b, client) => {
      const root = await makeProject(...(runtime === 'node' ? ['--runtime', 'node'] : []))
      await kivo(root, 'add', 'config', '--provider', 'zod')
      expect((await kivo(root, 'add', capability, '--provider', a)).code).toBe(0)
      expect(await exists(root, client)).toBe(true)

      for (const to of [b, a]) {
        const dry = await kivo(root, 'add', capability, '--provider', to, '--dry-run')
        expect(dry.code).toBe(0)
        expect(dry.stdout).not.toContain(`delete ${client}`)
        const swapped = await kivo(root, 'add', capability, '--provider', to)
        expect(swapped.code, swapped.stderr).toBe(0)
        expect(await exists(root, client)).toBe(true)
      }
    },
  )

  it.each([
    ['mail', 'resend'],
    ['storage', 'fs'],
  ] as const)('add %s hints to import from the client', async (capability, provider) => {
    const root = await makeProject('--runtime', 'node')
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', capability, '--provider', provider)

    expect(result.stdout + result.stderr).toContain(`shared/${capability}/client`)
  })
})

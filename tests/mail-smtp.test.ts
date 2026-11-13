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

const PORT = 'src/shared/ports/mail.port.ts'
const ADAPTER = 'src/shared/adapters/smtp-mail.adapter.ts'
const ADAPTER_TEST = 'src/shared/adapters/smtp-mail.adapter.test.ts'
const RESEND = 'src/shared/adapters/resend-mail.adapter.ts'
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
  const added = await kivo(root, 'add', 'mail', '--provider', 'smtp')
  expect(added.code, added.stderr).toBe(0)
  return root
}

describe('mail smtp provider', () => {
  it('registers for node only requiring config with nodemailer pinned', () => {
    const smtp = capabilities.mail?.providers.smtp

    expect(smtp?.runtimes).toEqual(['node'])
    expect(smtp?.requires?.capabilities).toEqual(['config'])
    expect(smtp?.dependencies).toEqual([`nodemailer@${versions.nodemailer}`])
  })

  it('exits 2 without config', async () => {
    const root = await makeProject('--runtime', 'node')

    const result = await kivo(root, 'add', 'mail', '--provider', 'smtp')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('mail requires config. Run: kivo add config --provider zod')
  })

  it('adds port, adapter and config keys on node', async () => {
    const root = await withMail('--runtime', 'node')

    expect((await manifestOf(root)).capabilities.mail).toEqual({ provider: 'smtp' })
    await expect(access(join(root, PORT))).resolves.toBeUndefined()
    await expect(access(join(root, ADAPTER))).resolves.toBeUndefined()
    await expect(access(join(root, ADAPTER_TEST))).resolves.toBeUndefined()
    const config = await read(root, CONFIG)
    for (const key of ['SMTP_URL', 'MAIL_FROM']) expect(config).toContain(key)
    expect(config).not.toContain('RESEND')
  })

  it('is refused on cloudflare-workers', async () => {
    const root = await makeProject('--runtime', 'cloudflare-workers')
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'mail', '--provider', 'smtp')

    expect(result.code).toBe(2)
    await expect(access(join(root, ADAPTER))).rejects.toThrow()
  })

  it('is a no-op on rerun', async () => {
    const root = await withMail('--runtime', 'node')

    const result = await kivo(root, 'add', 'mail', '--provider', 'smtp')

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).not.toMatch(/^(create|update|delete) /m)
  })

  it('swaps resend to smtp and back through the plan', async () => {
    const root = await makeProject('--runtime', 'node')
    await kivo(root, 'add', 'config', '--provider', 'zod')
    await kivo(root, 'add', 'mail', '--provider', 'resend')

    const toSmtp = await kivo(root, 'add', 'mail', '--provider', 'smtp')

    expect(toSmtp.code, toSmtp.stderr).toBe(0)
    expect(toSmtp.stdout).toContain('swapped mail from resend to smtp')
    expect(toSmtp.stdout).toContain(`delete ${RESEND}`)
    expect(toSmtp.stdout).toContain(`create ${ADAPTER}`)
    await expect(access(join(root, RESEND))).rejects.toThrow()
    const smtpConfig = await read(root, CONFIG)
    expect(smtpConfig).toContain('SMTP_URL')
    expect(smtpConfig).not.toContain('RESEND_API_KEY')

    const toResend = await kivo(root, 'add', 'mail', '--provider', 'resend')

    expect(toResend.code, toResend.stderr).toBe(0)
    expect(toResend.stdout).toContain(`delete ${ADAPTER}`)
    const resendConfig = await read(root, CONFIG)
    expect(resendConfig).toContain('RESEND_API_KEY')
    expect(resendConfig).not.toContain('SMTP_URL')
  })

  it('set runtime to workers warns and points to resend', async () => {
    const root = await withMail('--runtime', 'node')

    const result = await kivo(root, 'set', 'runtime', 'cloudflare-workers')

    expect(result.stdout + result.stderr).toContain(
      'mail provider "smtp" does not support cloudflare-workers. Switch with: kivo add mail --provider resend',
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
      capabilities: { config: { provider: 'zod' }, mail: { provider: 'smtp' } },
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

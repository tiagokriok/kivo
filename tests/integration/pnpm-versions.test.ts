import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'
import { runCli } from '../helpers/run-cli.js'

const run = promisify(execFile)
const env = { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' }

// The default of Cloudflare's build image, and a version that fails on unapproved build scripts.
const OLD_PNPM = '9.10.0'
const NEW_PNPM = '12.11.2'

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')('pnpm versions (integration)', () => {
  const roots: string[] = []

  afterAll(async () => {
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
  })

  it.each(['cloudflare-workers', 'node'])(
    'a %s project locked by a new pnpm installs with the pnpm of Cloudflare builds',
    {
      timeout: 300_000,
    },
    async (runtime) => {
      const root = await mkdtemp(join(tmpdir(), 'kivo-pnpm-'))
      roots.push(root)
      const flags = ['--yes', '--skip-install', '--skip-git', '--package-manager', 'pnpm']
      const created = await runCli(['create-kivo', 'my-api', ...flags, '--runtime', runtime], {
        cwd: root,
      })
      expect(created.code, created.stderr).toBe(0)
      const app = join(root, 'my-api')
      const pnpm = (version: string, ...args: string[]) =>
        run('npx', ['--yes', `pnpm@${version}`, ...args], { cwd: app, env }).catch((error) => {
          throw new Error(`pnpm ${version}: ${error.stdout}${error.stderr}`)
        })

      await pnpm(NEW_PNPM, 'install', '--no-frozen-lockfile')
      await rm(join(app, 'node_modules'), { recursive: true, force: true })
      await pnpm(OLD_PNPM, 'install', '--frozen-lockfile')
      await pnpm(OLD_PNPM, 'run', 'typecheck')
    },
  )
})

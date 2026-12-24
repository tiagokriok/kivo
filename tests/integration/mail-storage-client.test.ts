import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'
import { versions } from '../../packages/cli/src/versions.js'
import { runCli } from '../helpers/run-cli.js'

const run = promisify(execFile)
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        (key === 'VITEST_MAX_WORKERS' || !key.startsWith('VITEST')) && !key.startsWith('NODE_ENV'),
    ),
  ),
  WRANGLER_SEND_METRICS: 'false',
  CI: '1',
}

const nodeMailUser = `import { getMailer } from './shared/mail/client'

export const mailer = getMailer(process.env)
export const sameMailer = getMailer(process.env) === mailer
export const send = () => mailer.send({ to: 'ada@example.com', subject: 'Hi', text: 'Hi' })
`

const workersStorageUser = `import { getStorage } from './shared/storage/client'

export const storageFor = (env: object) => getStorage(env)
`

const nodeStorageUser = `import { getStorage } from './shared/storage/client'

export const storage = getStorage(process.env)
export const sameStorage = getStorage(process.env) === storage
`

const nodeStorageTest = `import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { getStorage } from './shared/storage/client'

it('round-trips through the client', async () => {
  const env = { STORAGE_DIR: await mkdtemp(join(tmpdir(), 'kivo-client-')) }
  const storage = getStorage(env)
  expect(getStorage(env)).toBe(storage)
  await storage.put('a.txt', new TextEncoder().encode('hi').buffer as ArrayBuffer)
  expect(await new Response((await storage.get('a.txt'))?.body).text()).toBe('hi')
})
`

const nodeMailTest = `import { expect, it } from 'vitest'
import { getMailer } from './shared/mail/client'

it('is memoized per env and fails send when unconfigured', async () => {
  const env = {}
  const mailer = getMailer(env)
  expect(getMailer(env)).toBe(mailer)
  await expect(mailer.send({ to: 'ada@example.com', subject: 'Hi', text: 'Hi' })).rejects.toMatchObject({
    code: 'not_configured',
  })
})
`

const kivo = async (app: string, ...args: string[]) => {
  const result = await runCli(['kivo', ...args], { cwd: app })
  expect(result.code, `${args.join(' ')}\n${result.stderr}`).toBe(0)
}

const check = async (app: string) => {
  const bin = join(app, 'node_modules', '.bin')
  await run(join(bin, 'biome'), ['check', '--write', '.'], { cwd: app, env }).catch((error) => {
    throw new Error(`${error.stdout}${error.stderr}`)
  })
  await run('npm', ['run', 'typecheck'], { cwd: app, env }).catch((error) => {
    throw new Error(`${error.stdout}${error.stderr}`)
  })
}

const install = (app: string, ...packages: string[]) =>
  run('npm', ['install', '--no-audit', '--no-fund', ...packages], { cwd: app, env })

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')(
  'mail and storage clients across provider swaps (integration)',
  () => {
    const roots: string[] = []

    afterAll(async () => {
      await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
    })

    const makeApp = async (...flags: string[]) => {
      const root = await mkdtemp(join(tmpdir(), 'kivo-client-'))
      roots.push(root)
      const created = await runCli(
        ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', ...flags],
        { cwd: root },
      )
      expect(created.code).toBe(0)
      const app = join(root, 'my-api')
      await install(app)
      await kivo(app, 'add', 'config', '--provider', 'zod')
      await install(app, `zod@${versions.zod}`)
      return app
    }

    it('mail resend <-> smtp keeps a getMailer import compiling and working', {
      timeout: 600_000,
    }, async () => {
      const app = await makeApp('--runtime', 'node')
      await kivo(app, 'add', 'mail', '--provider', 'resend')
      await writeFile(join(app, 'src/user-mail.ts'), nodeMailUser)
      await writeFile(join(app, 'src/user-mail.test.ts'), nodeMailTest)
      await check(app)

      await kivo(app, 'add', 'mail', '--provider', 'smtp')
      await install(app, `nodemailer@${versions.nodemailer}`)
      await check(app)
      const smtp = await run('npm', ['test'], { cwd: app, env })
      expect(smtp.stdout).not.toMatch(/\d+ failed/)

      await kivo(app, 'add', 'mail', '--provider', 'resend')
      await check(app)
      const resend = await run('npm', ['test'], { cwd: app, env })
      expect(resend.stdout).not.toMatch(/\d+ failed/)
    })

    it('storage s3 <-> fs keeps a getStorage import compiling and working', {
      timeout: 600_000,
    }, async () => {
      const app = await makeApp('--runtime', 'node')
      await kivo(app, 'add', 'storage', '--provider', 's3')
      await install(app, `aws4fetch@${versions.aws4fetch}`)
      await writeFile(join(app, 'src/user-storage.ts'), nodeStorageUser)
      await check(app)

      await kivo(app, 'add', 'storage', '--provider', 'fs')
      await writeFile(join(app, 'src/user-storage.test.ts'), nodeStorageTest)
      await check(app)
      const fs = await run('npm', ['test'], { cwd: app, env })
      expect(fs.stdout).not.toMatch(/\d+ failed/)

      await kivo(app, 'add', 'storage', '--provider', 's3')
      await check(app)
    })

    it('storage s3 <-> r2-binding keeps a getStorage import compiling on workers', {
      timeout: 600_000,
    }, async () => {
      const app = await makeApp()
      await kivo(app, 'add', 'storage', '--provider', 's3')
      await install(app, `aws4fetch@${versions.aws4fetch}`)
      await writeFile(join(app, 'src/user-storage.ts'), workersStorageUser)
      await check(app)

      await kivo(app, 'add', 'storage', '--provider', 'r2-binding')
      const wranglerPath = join(app, 'wrangler.jsonc')
      const wrangler = JSON.parse(await readFile(wranglerPath, 'utf8'))
      wrangler.r2_buckets = [{ binding: 'BUCKET', bucket_name: 'my-api' }]
      await writeFile(wranglerPath, `${JSON.stringify(wrangler, null, 2)}\n`)
      await install(app, '-D', `miniflare@${versions.miniflare}`)
      await run('npm', ['run', 'cf-typegen'], { cwd: app, env })
      await check(app)

      await kivo(app, 'add', 'storage', '--provider', 's3')
      await check(app)
    })
  },
)

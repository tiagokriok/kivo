import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'
import { installDeps } from '../helpers/install-deps.js'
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

const appTest = `import { Hono } from 'hono'
import { describe, expect, it, vi } from 'vitest'
import { sendWelcomeJob } from './jobs/send-welcome.job'
import { getQueue } from './shared/queue/client'

const app = new Hono().post('/welcome', async (c) => {
  try {
    await getQueue().enqueue('send-welcome', await c.req.json())
  } catch {
    return c.json({ error: 'invalid' }, 422)
  }
  return c.json({ ok: true }, 202)
})

const post = (body: unknown) =>
  app.request('/welcome', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  })

describe('queue through a request', () => {
  it('enqueues a valid payload and the job runs', async () => {
    const handler = vi.spyOn(sendWelcomeJob, 'handler')

    expect((await post({ id: 'u1' })).status).toBe(202)
    await vi.waitFor(() =>
      expect(handler).toHaveBeenCalledExactlyOnceWith({ id: 'u1' }, expect.anything()),
    )
  })

  it('rejects an invalid payload', async () => {
    expect((await post({ id: 1 })).status).toBe(422)
  })
})
`

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')('queue memory (integration)', () => {
  const roots: string[] = []

  afterAll(async () => {
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
  })

  it.each([
    ['cloudflare-workers', []],
    ['node', ['--runtime', 'node']],
  ] as const)(
    'generated queue and job typecheck, lint and pass their tests on %s',
    { timeout: 600_000 },
    async (_runtime, flags) => {
      const root = await mkdtemp(join(tmpdir(), 'kivo-queue-memory-'))
      roots.push(root)
      const created = await runCli(
        ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', ...flags],
        { cwd: root },
      )
      expect(created.code).toBe(0)
      const app = join(root, 'my-api')
      await installDeps(app, { env })

      const added = await runCli(['kivo', 'add', 'queue', '--provider', 'memory'], { cwd: app })
      expect(added.code, added.stderr).toBe(0)
      for (const job of ['send-welcome', 'order-paid']) {
        const generated = await runCli(['kivo', 'g', 'job', job], { cwd: app })
        expect(generated.code, generated.stderr).toBe(0)
      }
      const rerun = await runCli(['kivo', 'g', 'job', 'send-welcome'], { cwd: app })
      expect(rerun.code).toBe(0)
      expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)

      await writeFile(join(app, 'src/queue-app.test.ts'), appTest)

      await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], { cwd: app, env })
      await run('npm', ['run', 'typecheck'], { cwd: app, env }).catch((error) => {
        throw new Error(`${error.stdout}${error.stderr}`)
      })
      const tested = await run('npm', ['test'], { cwd: app, env }).catch((error) => {
        throw new Error(`${error.stdout}${error.stderr}`)
      })
      expect(tested.stdout).not.toMatch(/\d+ failed/)
    },
  )
})

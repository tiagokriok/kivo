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
import { describe, expect, it } from 'vitest'
import { getEventBus } from './shared/events/client'

const app = new Hono().post('/users', async (c) => {
  try {
    await getEventBus().publish('user-created', await c.req.json())
  } catch {
    return c.json({ error: 'invalid' }, 422)
  }
  return c.json({ ok: true }, 201)
})

const post = (body: unknown) =>
  app.request('/users', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  })

describe('events through a request', () => {
  it('publishes a valid payload', async () => {
    expect((await post({ id: 'u1' })).status).toBe(201)
  })

  it('rejects an invalid payload', async () => {
    expect((await post({ id: 1 })).status).toBe(422)
  })

  it('a failing listener does not break the request', async () => {
    const off = getEventBus().subscribe('user-created', () => {
      throw new Error('listener failure')
    })

    expect((await post({ id: 'u2' })).status).toBe(201)
    off()
  })
})
`

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')('events memory (integration)', () => {
  const roots: string[] = []

  afterAll(async () => {
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
  })

  it.each([
    ['cloudflare-workers', []],
    ['node', ['--runtime', 'node']],
  ] as const)(
    'generated events and listener typecheck, lint and pass their tests on %s',
    { timeout: 600_000 },
    async (_runtime, flags) => {
      const root = await mkdtemp(join(tmpdir(), 'kivo-events-memory-'))
      roots.push(root)
      const created = await runCli(
        ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', ...flags],
        { cwd: root },
      )
      expect(created.code).toBe(0)
      const app = join(root, 'my-api')
      await installDeps(app, { env })

      const added = await runCli(['kivo', 'add', 'events', '--provider', 'memory'], { cwd: app })
      expect(added.code, added.stderr).toBe(0)
      for (const event of ['user-created', 'order-paid']) {
        const generated = await runCli(['kivo', 'g', 'listener', event], { cwd: app })
        expect(generated.code, generated.stderr).toBe(0)
      }
      const rerun = await runCli(['kivo', 'g', 'listener', 'user-created'], { cwd: app })
      expect(rerun.code).toBe(0)
      expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)

      await writeFile(join(app, 'src/events-app.test.ts'), appTest)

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

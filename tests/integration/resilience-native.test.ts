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
import { circuitBreaker, CircuitOpenError, retry, timeout, TimeoutError } from './shared/resilience'

const breaker = circuitBreaker({ failureThreshold: 2, coolDownMs: 60_000 })

const upstream = (calls: { count: number }, fail: boolean) => async (signal: AbortSignal) => {
  calls.count += 1
  if (fail) throw new Error('upstream down')
  if (signal.aborted) throw signal.reason
  return 'data'
}

const app = new Hono().get('/data', async (c) => {
  const calls = { count: 0 }
  try {
    const data = await retry(
      () => breaker.execute(() => timeout(upstream(calls, c.req.query('fail') === '1'), 1000)),
      { maxAttempts: 2, baseDelayMs: 1 },
    )
    return c.json({ data })
  } catch (error) {
    if (error instanceof CircuitOpenError) return c.json({ error: 'open' }, 503)
    if (error instanceof TimeoutError) return c.json({ error: 'timeout' }, 504)
    return c.json({ error: 'failed' }, 502)
  }
})

describe('resilience through a request', () => {
  it('serves a healthy upstream', async () => {
    const response = await app.request('/data')

    expect(response.status).toBe(200)
  })

  it('fails then opens the circuit', async () => {
    expect((await app.request('/data?fail=1')).status).toBe(502)
    expect((await app.request('/data?fail=1')).status).toBe(503)
    expect((await app.request('/data')).status).toBe(503)
  })
})
`

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')(
  'resilience native (integration)',
  () => {
    const roots: string[] = []

    afterAll(async () => {
      await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
    })

    it.each([
      ['cloudflare-workers', []],
      ['node', ['--runtime', 'node']],
    ] as const)(
      'generated resilience helpers typecheck, lint and pass their tests on %s',
      { timeout: 600_000 },
      async (_runtime, flags) => {
        const root = await mkdtemp(join(tmpdir(), 'kivo-resilience-native-'))
        roots.push(root)
        const created = await runCli(
          ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', ...flags],
          { cwd: root },
        )
        expect(created.code).toBe(0)
        const app = join(root, 'my-api')
        await installDeps(app, { env })

        const added = await runCli(['kivo', 'add', 'resilience', '--provider', 'native'], {
          cwd: app,
        })
        expect(added.code, added.stderr).toBe(0)

        await writeFile(join(app, 'src/resilience-app.test.ts'), appTest)

        await run(
          join(app, 'node_modules', '.bin', 'biome'),
          ['check', '--write', 'src/resilience-app.test.ts'],
          {
            cwd: app,
            env,
          },
        )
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
  },
)

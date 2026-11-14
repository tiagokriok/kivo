import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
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

const upstreamTest = `/// <reference types="node" />
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { getHttpClient } from './client'

let server: Server
let base: string
let healthy = false
const hits = new Map<string, number>()

beforeAll(async () => {
  server = createServer((req, res) => {
    const key = \`\${req.method} \${req.url}\`
    const count = (hits.get(key) ?? 0) + 1
    hits.set(key, count)
    res.setHeader('content-type', 'application/json')
    const path = req.url
    if (path === '/flaky' && count <= 2) {
      res.statusCode = 503
      res.end('{}')
    } else if (path === '/limited' && count === 1) {
      res.statusCode = 429
      res.setHeader('retry-after', '1')
      res.end('{}')
    } else if (path === '/down') {
      res.statusCode = 500
      res.end('{}')
    } else if (path === '/toggle') {
      res.statusCode = healthy ? 200 : 503
      res.end('{"ok":true}')
    } else if (path === '/missing') {
      res.statusCode = 404
      res.end('{}')
    } else {
      res.end(JSON.stringify({ count }))
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = \`http://127.0.0.1:\${(server.address() as AddressInfo).port}\`
})

afterAll(async () => {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
})

const failure = (promise: Promise<unknown>) => promise.catch((caught: unknown) => caught)
const env = () => ({ HTTP_BASE_URL: base, HTTP_TIMEOUT_MS: '500' })

describe('getHttpClient with resilience against a local upstream', () => {
  it('retries a failing upstream until it recovers', async () => {
    const result = await getHttpClient(env()).get('/flaky')

    expect(result).toEqual({ count: 3 })
    expect(hits.get('GET /flaky')).toBe(3)
  })

  it('waits out Retry-After on 429', async () => {
    const started = performance.now()

    const result = await getHttpClient(env()).get('/limited')

    expect(result).toEqual({ count: 2 })
    expect(performance.now() - started).toBeGreaterThanOrEqual(900)
  })

  it('does not retry POST by default and does not retry 404', async () => {
    const http = getHttpClient(env())

    const post = await failure(http.post('/down', {}))
    const missing = await failure(http.get('/missing'))

    expect(post).toMatchObject({ code: 'http_status', status: 500 })
    expect(missing).toMatchObject({ code: 'http_status', status: 404 })
    expect(hits.get('POST /down')).toBe(1)
    expect(hits.get('GET /missing')).toBe(1)
  })

  it('retries POST with the per-call opt-in', async () => {
    const http = getHttpClient(env())

    const error = await failure(
      http.post('/down', {}, { retry: { maxAttempts: 2, baseDelayMs: 5 } }),
    )

    expect(error).toMatchObject({ code: 'http_status', status: 500 })
    expect(hits.get('POST /down')).toBe(3)
  })

  it('opens the breaker after repeated failed calls, then recovers after the cool down', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const http = getHttpClient(env())
      for (let call = 0; call < 5; call++) {
        expect(await failure(http.get('/toggle'))).toMatchObject({ status: 503 })
      }
      const seen = hits.get('GET /toggle')

      const open = await failure(http.get('/toggle'))

      expect(open).toMatchObject({ code: 'circuit_open' })
      expect((open as { cause: unknown }).cause).toMatchObject({ status: 503 })
      expect(hits.get('GET /toggle')).toBe(seen)
      healthy = true
      vi.setSystemTime(Date.now() + 31_000)
      expect(await http.get('/toggle')).toEqual({ ok: true })
    } finally {
      vi.useRealTimers()
    }
  })
})
`

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')(
  'http + resilience (integration)',
  () => {
    const roots: string[] = []

    afterAll(async () => {
      await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
    })

    it.each([
      ['cloudflare-workers', [], ['resilience', 'http']],
      ['node', ['--runtime', 'node'], ['http', 'resilience']],
    ] as const)(
      'retries and trips the breaker against a local upstream on %s',
      { timeout: 600_000 },
      async (_runtime, flags, order) => {
        const root = await mkdtemp(join(tmpdir(), 'kivo-http-resilience-'))
        roots.push(root)
        const created = await runCli(
          ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', ...flags],
          { cwd: root },
        )
        expect(created.code).toBe(0)
        const app = join(root, 'my-api')
        await run('npm', ['install', '--no-audit', '--no-fund'], { cwd: app, env })

        const config = await runCli(['kivo', 'add', 'config', '--provider', 'zod'], { cwd: app })
        expect(config.code, config.stderr).toBe(0)
        for (const name of order) {
          const added = await runCli(
            ['kivo', 'add', name, '--provider', name === 'http' ? 'fetch' : 'native'],
            { cwd: app },
          )
          expect(added.code, added.stderr).toBe(0)
        }
        const rerun = await runCli(['kivo', 'add', 'http', '--provider', 'fetch'], { cwd: app })
        expect(rerun.code).toBe(0)
        expect(rerun.stdout).not.toMatch(/^(create|update|delete|conflict) /m)

        await run('npm', ['install', '--no-audit', '--no-fund'], { cwd: app, env })
        if (flags.length === 0) {
          await run(
            'npm',
            ['install', '--no-audit', '--no-fund', '-D', `@types/node@${versions.nodeTypes}`],
            { cwd: app, env },
          )
        }
        await writeFile(join(app, 'src/shared/http/resilient.test.ts'), upstreamTest)

        await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], { cwd: app, env })
        await run('npm', ['run', 'typecheck'], { cwd: app, env }).catch((error) => {
          throw new Error(`${error.stdout}${error.stderr}`)
        })
        const tested = await run('npm', ['test'], { cwd: app, env }).catch((error) => {
          throw new Error(`${error.stdout}${error.stderr}`)
        })
        expect(tested.stdout).not.toContain('failed')
      },
    )
  },
)

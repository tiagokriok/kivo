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
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { HttpError } from '../ports/http.port'
import { getHttpClient } from './client'

let server: Server
let base: string
const seen: { method?: string; auth?: string; body?: string }[] = []

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      seen.push({
        method: req.method,
        auth: req.headers.authorization,
        body: Buffer.concat(chunks).toString(),
      })
      const path = req.url?.split('?')[0]
      if (path === '/users') {
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ id: 7, name: 'Ada' }))
      } else if (path === '/echo') {
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ received: JSON.parse(Buffer.concat(chunks).toString()) }))
      } else if (path === '/empty') {
        res.statusCode = 204
        res.end()
      } else if (path === '/boom') {
        res.statusCode = 500
        res.end('nope')
      } else if (path === '/html') {
        res.end('<html></html>')
      } else if (path === '/slow') {
        setTimeout(() => res.end('{}'), 2_000).unref()
      } else if (path === '/drop') {
        req.socket.destroy()
      } else {
        res.statusCode = 404
        res.end()
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = \`http://127.0.0.1:\${(server.address() as AddressInfo).port}\`
})

afterAll(async () => {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
})

const failure = (promise: Promise<unknown>) => promise.catch((caught: unknown) => caught)
const config = () => ({ HTTP_BASE_URL: base, HTTP_TIMEOUT_MS: '300' })

describe('getHttpClient against a local upstream', () => {
  it('returns a typed body and reuses the client per env', async () => {
    const env = config()
    const user = await getHttpClient(env).get('/users', {
      schema: z.object({ id: z.number(), name: z.string() }),
    })

    expect(user.name).toBe('Ada')
    expect(getHttpClient(env)).toBe(getHttpClient(env))
  })

  it('round-trips JSON bodies for post, put and patch', async () => {
    const http = getHttpClient(config())

    expect(await http.post('/echo', { a: 1 })).toEqual({ received: { a: 1 } })
    expect(await http.put('/echo', { b: 2 })).toEqual({ received: { b: 2 } })
    expect(await http.patch('/echo', { c: 3 })).toEqual({ received: { c: 3 } })
    expect(await http.delete('/empty')).toBeUndefined()
  })

  it('maps upstream failures to typed errors', async () => {
    const http = getHttpClient(config())

    const status = await failure(http.get('/boom'))
    const invalid = await failure(http.get('/html'))
    const mismatch = await failure(http.get('/users', { schema: z.object({ id: z.string() }) }))
    const timeout = await failure(http.get('/slow'))
    const network = await failure(http.get('/drop'))
    const refused = await failure(http.get('http://127.0.0.1:1/x'))

    expect(status).toBeInstanceOf(HttpError)
    expect(status).toMatchObject({ code: 'http_status', status: 500, method: 'GET' })
    expect((status as HttpError).url).toBe(\`\${base}/boom\`)
    expect(invalid).toMatchObject({ code: 'invalid_body' })
    expect(mismatch).toMatchObject({ code: 'invalid_body' })
    expect(timeout).toMatchObject({ code: 'timeout' })
    expect(network).toMatchObject({ code: 'network' })
    expect(refused).toMatchObject({ code: 'network' })
  })

  it('overrides the timeout per call', async () => {
    const http = getHttpClient({ HTTP_BASE_URL: base, HTTP_TIMEOUT_MS: '5000' })

    const error = await failure(http.get('/slow', { timeoutMs: 50 }))

    expect(error).toMatchObject({ code: 'timeout' })
  })

  it('sends auth headers upstream but redacts them in errors', async () => {
    const http = getHttpClient(config())

    const error = await failure(http.get('/boom', { headers: { authorization: 'Bearer s3cret' } }))

    expect(seen.at(-1)?.auth).toBe('Bearer s3cret')
    expect(JSON.stringify(error)).not.toContain('s3cret')
    expect((error as HttpError).headers.authorization).toBe('[redacted]')
  })
})
`

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')('http fetch (integration)', () => {
  const roots: string[] = []

  afterAll(async () => {
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
  })

  it.each([
    ['cloudflare-workers', []],
    ['node', ['--runtime', 'node']],
  ] as const)(
    'generated http client typechecks, lints and passes its tests on %s',
    { timeout: 600_000 },
    async (_runtime, flags) => {
      const root = await mkdtemp(join(tmpdir(), 'kivo-http-fetch-'))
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
      const added = await runCli(['kivo', 'add', 'http', '--provider', 'fetch'], { cwd: app })
      expect(added.code, added.stderr).toBe(0)
      const rerun = await runCli(['kivo', 'add', 'http', '--provider', 'fetch'], { cwd: app })
      expect(rerun.code).toBe(0)
      expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)

      await run('npm', ['install', '--no-audit', '--no-fund'], { cwd: app, env })
      if (flags.length === 0) {
        await run(
          'npm',
          ['install', '--no-audit', '--no-fund', '-D', `@types/node@${versions.nodeTypes}`],
          { cwd: app, env },
        )
      }
      await writeFile(join(app, 'src/shared/http/client.test.ts'), upstreamTest)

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
})

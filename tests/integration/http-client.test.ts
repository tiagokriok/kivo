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

const upstreamTest = `/// <reference types="node" />
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { getConfig } from '../../config'
import { getHttpClient } from './client'

const servers: Server[] = []
const seen: Record<string, { path?: string; auth?: string }[]> = { github: [], billing: [] }
const bases: Record<string, string> = {}

const listen = async (name: string) => {
  const server = createServer((req, res) => {
    seen[name]?.push({ path: req.url, auth: req.headers.authorization })
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ from: name }))
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  bases[name] = \`http://127.0.0.1:\${(server.address() as AddressInfo).port}\`
}

beforeAll(async () => {
  await Promise.all([listen('github'), listen('billing')])
})

afterAll(async () => {
  await Promise.all(
    servers.map((server) => {
      server.closeAllConnections()
      return new Promise((resolve) => server.close(resolve))
    }),
  )
})

const schema = z.object({ from: z.string() })
const config = () => ({
  HTTP_GITHUB_BASE_URL: bases.github,
  HTTP_GITHUB_TOKEN: 'gh-token',
  HTTP_BILLING_BASE_URL: bases.billing,
})

describe('named http clients against local upstreams', () => {
  it('routes each name to its own upstream and token', async () => {
    const env = config()

    const gh = await getHttpClient(env, 'github').get('/repos', { schema })
    const billing = await getHttpClient(env, 'billing').get('/invoices', { schema })

    expect(gh.from).toBe('github')
    expect(billing.from).toBe('billing')
    expect(seen.github).toEqual([{ path: '/repos', auth: 'Bearer gh-token' }])
    expect(seen.billing).toEqual([{ path: '/invoices', auth: undefined }])
  })

  it('reuses one client per env and name', () => {
    const env = config()

    expect(getHttpClient(env, 'github')).toBe(getHttpClient(env, 'github'))
    expect(getHttpClient(env, 'github')).not.toBe(getHttpClient(env, 'billing'))
  })

  it('refuses to start in production without a token', () => {
    expect(() => getConfig({ APP_ENV: 'production', HTTP_GITHUB_TOKEN: 'x' })).toThrow(
      /HTTP_BILLING_TOKEN/,
    )
  })
})
`

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')('http-client (integration)', () => {
  const roots: string[] = []

  afterAll(async () => {
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
  })

  it.each([
    ['cloudflare-workers', []],
    ['node', ['--runtime', 'node']],
  ] as const)(
    'generated named clients typecheck, lint and pass their tests on %s',
    { timeout: 600_000 },
    async (_runtime, flags) => {
      const root = await mkdtemp(join(tmpdir(), 'kivo-http-client-'))
      roots.push(root)
      const created = await runCli(
        ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', ...flags],
        { cwd: root },
      )
      expect(created.code).toBe(0)
      const app = join(root, 'my-api')
      await run('npm', ['install', '--no-audit', '--no-fund'], { cwd: app, env })

      for (const args of [
        ['add', 'config', '--provider', 'zod'],
        ['add', 'http', '--provider', 'fetch'],
        ['g', 'http-client', 'github', '--base-url', 'https://api.github.com'],
        ['g', 'http-client', 'billing', '--base-url', 'https://billing.example.com/v2'],
      ]) {
        const result = await runCli(['kivo', ...args], { cwd: app })
        expect(result.code, result.stderr).toBe(0)
      }
      const rerun = await runCli(
        ['kivo', 'g', 'http-client', 'github', '--base-url', 'https://api.github.com'],
        { cwd: app },
      )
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
      await writeFile(join(app, 'src/shared/http/named.test.ts'), upstreamTest)

      await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], { cwd: app, env })
      await run('npm', ['run', 'typecheck'], { cwd: app, env }).catch((error) => {
        throw new Error(`${error.stdout}${error.stderr}`)
      })
      const tested = await run('npm', ['test'], { cwd: app, env }).catch((error) => {
        throw new Error(`${error.stdout}${error.stderr}`)
      })
      expect(tested.stdout).not.toContain('failed')
      expect(await readFile(join(app, 'src/http/github.client.test.ts'), 'utf8')).toBeTruthy()
    },
  )
})

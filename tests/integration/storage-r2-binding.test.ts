import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { versions } from '../../packages/cli/src/versions.js'
import { installDeps } from '../helpers/install-deps.js'
import { runCli } from '../helpers/run-cli.js'
import {
  freePort,
  type Server,
  startServer,
  stopServer,
  waitForHealth,
} from './full-stack-fixture.js'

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

const probeWorker = `import { createStorage } from './shared/adapters/r2-storage.adapter'

export default {
  async fetch(request: Request, env: Record<string, unknown>) {
    const url = new URL(request.url)
    if (url.pathname === '/health') return new Response('ok')
    const key = decodeURIComponent(url.pathname.slice('/objects/'.length))
    const storage = createStorage(env)
    if (request.method === 'PUT') {
      const length = Number(request.headers.get('content-length'))
      await storage.put(key, request.body ?? new ArrayBuffer(0), {
        contentType: request.headers.get('content-type') ?? undefined,
        contentLength: length,
      })
      return new Response(null, { status: 201 })
    }
    if (request.method === 'DELETE') {
      await storage.delete(key)
      return new Response(null, { status: 204 })
    }
    if (url.searchParams.has('signed')) {
      try {
        return new Response(await storage.signedUrl(key))
      } catch (error) {
        return new Response((error as Error).name, { status: 501 })
      }
    }
    const found = await storage.get(key)
    if (!found) return new Response('missing', { status: 404 })
    return new Response(found.body, {
      headers: { 'content-type': found.contentType ?? 'application/octet-stream' },
    })
  },
}
`

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')(
  'storage r2-binding (integration)',
  () => {
    let root: string | undefined
    let app: string
    let server: Server | undefined

    beforeAll(async () => {
      root = await mkdtemp(join(tmpdir(), 'kivo-storage-r2-'))
      const created = await runCli(
        ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git'],
        { cwd: root },
      )
      expect(created.code).toBe(0)
      app = join(root, 'my-api')
      for (const args of [
        ['add', 'config', '--provider', 'zod'],
        ['add', 'storage', '--provider', 'r2-binding'],
      ]) {
        const added = await runCli(['kivo', ...args], { cwd: app })
        expect(added.code, added.stderr).toBe(0)
      }
      await installDeps(app, { env })
      await run(
        'npm',
        ['install', '--no-audit', '--no-fund', '-D', `miniflare@${versions.miniflare}`],
        { cwd: app, env },
      )
    }, 300_000)

    afterAll(async () => {
      await stopServer(server)
      if (root) await rm(root, { recursive: true, force: true })
    })

    it('typechecks, lints and passes its generated miniflare tests', {
      timeout: 300_000,
    }, async () => {
      const wranglerPath = join(app, 'wrangler.jsonc')
      const wranglerConfig = JSON.parse(await readFile(wranglerPath, 'utf8'))
      wranglerConfig.r2_buckets = [{ binding: 'BUCKET', bucket_name: 'my-api' }]
      await writeFile(wranglerPath, `${JSON.stringify(wranglerConfig, null, 2)}\n`)
      await run('npm', ['run', 'cf-typegen'], { cwd: app, env })

      await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], {
        cwd: app,
        env,
      }).catch((error) => {
        throw new Error(`${error.stdout}${error.stderr}`)
      })
      await run('npm', ['run', 'typecheck'], { cwd: app, env }).catch((error) => {
        throw new Error(`${error.stdout}${error.stderr}`)
      })
      const tested = await run('npm', ['test'], { cwd: app, env }).catch((error) => {
        throw new Error(`${error.stdout}${error.stderr}`)
      })
      expect(tested.stdout).not.toMatch(/\d+ failed/)
    })

    it('stores, serves and deletes objects in workerd with a streamed body', {
      timeout: 180_000,
    }, async () => {
      await writeFile(join(app, 'src', 'probe.ts'), probeWorker)
      await writeFile(
        join(app, 'probe.wrangler.jsonc'),
        JSON.stringify({
          name: 'probe',
          main: 'src/probe.ts',
          compatibility_date: '2026-11-01',
          r2_buckets: [{ binding: 'BUCKET', bucket_name: 'my-api' }],
        }),
      )
      const wrangler = join(app, 'node_modules', '.bin', 'wrangler')
      const port = await freePort()
      server = startServer(
        wrangler,
        [
          'dev',
          '-c',
          'probe.wrangler.jsonc',
          '--ip',
          '127.0.0.1',
          '--port',
          String(port),
          '--inspector-port',
          String(await freePort()),
        ],
        app,
        env,
      )
      const base = `http://127.0.0.1:${port}`
      await waitForHealth(base, server)

      const put = await fetch(`${base}/objects/docs/a%20b.txt`, {
        method: 'PUT',
        headers: { 'content-type': 'text/plain' },
        body: 'hello r2',
      })
      expect(put.status, server.output()).toBe(201)

      const got = await fetch(`${base}/objects/docs/a%20b.txt`)
      expect(got.status).toBe(200)
      expect(got.headers.get('content-type')).toContain('text/plain')
      expect(await got.text()).toBe('hello r2')

      const signed = await fetch(`${base}/objects/docs/a%20b.txt?signed`)
      expect(signed.status).toBe(501)
      expect(await signed.text()).toBe('SignedUrlUnsupportedError')

      expect((await fetch(`${base}/objects/docs/a%20b.txt`, { method: 'DELETE' })).status).toBe(204)
      expect((await fetch(`${base}/objects/docs/a%20b.txt`)).status).toBe(404)
    })
  },
)

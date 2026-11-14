import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { versions } from '../../packages/cli/src/versions.js'
import { runCli } from '../helpers/run-cli.js'
import { exerciseAuth } from './auth-fixture.js'
import { exerciseBetterAuth } from './better-auth-fixture.js'
import { exerciseWorkos } from './workos-fixture.js'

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

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number }
      server.close(() => resolve(port))
    })
  })

type Dev = { child: ChildProcess; output: () => string; spawnError: () => Error | undefined }

const isDead = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null

function startDev(command: string, args: string[], cwd: string): Dev {
  const child = spawn(command, args, {
    cwd,
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let buffer = ''
  let failure: Error | undefined
  const collect = (chunk: Buffer) => {
    buffer = `${buffer}${chunk}`.slice(-4000)
  }
  child.stdout?.on('data', collect)
  child.stderr?.on('data', collect)
  child.on('error', (error) => {
    failure = error
  })
  return { child, output: () => buffer, spawnError: () => failure }
}

async function waitForHealth(url: string, dev: Dev, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const error = dev.spawnError()
    if (error) throw new Error(`wrangler dev failed to spawn: ${error.message}`)
    if (isDead(dev.child)) {
      throw new Error(
        `wrangler dev exited (${dev.child.exitCode ?? dev.child.signalCode})\n${dev.output()}`,
      )
    }
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(5000) })
      if (response.status === 200) return response
    } catch {}
    await setTimeout(500)
  }
  throw new Error(`timed out waiting for ${url}\n${dev.output()}`)
}

async function stopDev(dev: Dev | undefined) {
  if (!dev) return
  const { child } = dev
  if (isDead(child)) return
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  try {
    if (child.pid) process.kill(-child.pid, 'SIGKILL')
    else child.kill('SIGKILL')
  } catch {
    return
  }
  await exited
}

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')('generated app (integration)', () => {
  let root: string | undefined
  let app: string
  let wrangler: string
  let dev: Dev | undefined

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'kivo-test-'))
    const cwd = root
    const created = await runCli(
      ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git'],
      { cwd },
    )
    expect(created.code).toBe(0)

    app = join(cwd, 'my-api')
    wrangler = join(app, 'node_modules', '.bin', 'wrangler')
    await run('npm', ['install', '--no-audit', '--no-fund'], { cwd: app, env })
  }, 300_000)

  afterAll(async () => {
    await stopDev(dev)
    if (root) await rm(root, { recursive: true, force: true })
  })

  it('typechecks and passes its own tests', { timeout: 120_000 }, async () => {
    await run('npm', ['run', 'typecheck'], { cwd: app, env })
    const tested = await run('npm', ['test'], { cwd: app, env })
    expect(tested.stdout).toContain('1 passed')
  })

  it('wires a generated controller and serves it via app.request()', {
    timeout: 120_000,
  }, async () => {
    for (const args of [
      ['g', 'module', 'users'],
      ['g', 'controller', 'users'],
    ]) {
      const generated = await runCli(['kivo', ...args], { cwd: app })
      expect(generated.code).toBe(0)
    }
    await writeFile(
      join(app, 'src', 'modules', 'users', 'adapters', 'inbound', 'users.controller.ts'),
      `import { Hono } from 'hono'
import type { AppEnv } from '../../../../env'

export type UsersServices = Record<string, never>

export function createUsersController(_resolve: (env: AppEnv['Bindings']) => UsersServices) {
  return new Hono<AppEnv>().get('/', (c) => c.json([{ id: 1 }]))
}
`,
    )
    await writeFile(
      join(app, 'src', 'users.test.ts'),
      `import { describe, expect, it } from 'vitest'
import { app } from './app'

describe('users controller', () => {
  it('is mounted under /users', async () => {
    const response = await app.request('/users')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual([{ id: 1 }])
  })
})
`,
    )
    await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], { cwd: app, env })
    await run('npm', ['run', 'typecheck'], { cwd: app, env })
    const tested = await run('npm', ['test'], { cwd: app, env })
    expect(tested.stdout).toContain('2 passed')
  })

  it('adds cors and serves its headers via app.request()', { timeout: 120_000 }, async () => {
    const added = await runCli(['kivo', 'add', 'cors', '--provider', 'hono'], { cwd: app })
    expect(added.code).toBe(0)
    await writeFile(
      join(app, 'src', 'cors.test.ts'),
      `import { describe, expect, it } from 'vitest'
import { app } from './app'

describe('cors', () => {
  it('sets the allow-origin header', async () => {
    const response = await app.request('/health', { headers: { Origin: 'https://example.com' } })
    expect(response.headers.get('access-control-allow-origin')).toBe('*')
  })

  it('answers preflight requests', async () => {
    const response = await app.request('/health', {
      method: 'OPTIONS',
      headers: { Origin: 'https://example.com', 'Access-Control-Request-Method': 'GET' },
    })
    expect(response.status).toBe(204)
    expect(response.headers.get('access-control-allow-methods')).toContain('GET')
  })
})
`,
    )
    await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], { cwd: app, env })
    await run('npm', ['run', 'typecheck'], { cwd: app, env })
    const tested = await run('npm', ['test'], { cwd: app, env })
    expect(tested.stdout).toContain('4 passed')
  })

  it('adds config, reads cors origins from it and rejects invalid env', {
    timeout: 120_000,
  }, async () => {
    const added = await runCli(['kivo', 'add', 'config', '--provider', 'zod'], { cwd: app })
    expect(added.code, added.stderr).toBe(0)
    await writeFile(
      join(app, 'src', 'config.test.ts'),
      `import { describe, expect, it } from 'vitest'
import { app } from './app'
import { getConfig } from './config'

const origin = 'https://example.com'

describe('config', () => {
  it('defaults cors origins to *', () => {
    expect(getConfig({}).corsOrigins).toEqual(['*'])
  })

  it('reads cors origins from the bindings', async () => {
    const env = { CORS_ORIGINS: 'https://a.com, https://example.com' }
    const allowed = await app.request('/health', { headers: { Origin: origin } }, env)
    const denied = await app.request('/health', { headers: { Origin: 'https://evil.com' } }, env)

    expect(allowed.headers.get('access-control-allow-origin')).toBe(origin)
    expect(denied.headers.get('access-control-allow-origin')).not.toBe('https://evil.com')
  })

  it('falls back to * for blank origins', () => {
    expect(getConfig({ CORS_ORIGINS: ' , ' }).corsOrigins).toEqual(['*'])
    expect(getConfig({ CORS_ORIGINS: '' }).corsOrigins).toEqual(['*'])
  })

  it('caches the parsed config per env object', () => {
    const env = { CORS_ORIGINS: 'https://a.com' }

    expect(getConfig(env)).toBe(getConfig(env))
  })

  it('fails with a clear message on invalid env', async () => {
    expect(() => getConfig({ APP_ENV: 'nope' })).toThrow(/Invalid environment[\\s\\S]*APP_ENV/)
    const response = await app.request('/health', {}, { APP_ENV: 'nope' })
    expect(response.status).toBe(500)
  })
})
`,
    )
    await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], { cwd: app, env })
    await run('npm', ['run', 'typecheck'], { cwd: app, env })
    const tested = await run('npm', ['test'], { cwd: app, env })
    expect(tested.stdout).not.toContain('failed')
  })

  it('adds logger and logs request JSON via app.request()', { timeout: 120_000 }, async () => {
    const added = await runCli(['kivo', 'add', 'logger', '--provider', 'console'], { cwd: app })
    expect(added.code, added.stderr).toBe(0)
    await writeFile(
      join(app, 'src', 'logger.test.ts'),
      `import { describe, expect, it, vi } from 'vitest'
import { app } from './app'

describe('logger', () => {
  it('logs one JSON line per request', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    await app.request('/health')
    expect(info).toHaveBeenCalledTimes(1)
    const entry = JSON.parse(info.mock.calls[0]?.[0] as string)
    expect(entry).toMatchObject({
      level: 'info',
      message: 'request',
      method: 'GET',
      path: '/health',
      status: 200,
    })
    expect(entry.durationMs).toBeGreaterThanOrEqual(0)
    expect(typeof entry.time).toBe('string')
    info.mockRestore()
  })
})
`,
    )
    await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], { cwd: app, env })
    await run('npm', ['run', 'typecheck'], { cwd: app, env })
    const tested = await run('npm', ['test'], { cwd: app, env })
    expect(tested.stdout).not.toContain('failed')
  })

  it('adds rate-limit with cors, config and logger installed and answers 429 past the limit', {
    timeout: 180_000,
  }, async () => {
    const added = await runCli(['kivo', 'add', 'rate-limit', '--provider', 'memory'], {
      cwd: app,
    })
    expect(added.code, added.stderr).toBe(0)
    const manifest = JSON.parse(await readFile(join(app, '.kivo', 'manifest.json'), 'utf8'))
    expect(Object.keys(manifest.capabilities).sort()).toEqual([
      'config',
      'cors',
      'logger',
      'rate-limit',
    ])
    await writeFile(
      join(app, 'src', 'rate-limit.test.ts'),
      `import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { app } from './app'
import type { AppEnv } from './env'
import { createMemoryRateLimitStore } from './shared/adapters/memory-rate-limit.adapter'
import { rateLimit } from './shared/middleware/rate-limit.middleware'

const clock = { t: 0 }
const build = () =>
  new Hono<AppEnv>()
    .use(rateLimit(createMemoryRateLimitStore({ now: () => clock.t }), { now: () => clock.t }))
    .get('/x', (c) => c.text('ok'))
const from = (target: ReturnType<typeof build>, ip: string) =>
  target.request('/x', { headers: { 'cf-connecting-ip': ip } })

describe('rate limit', () => {
  it('answers 429 with Retry-After from the shared clock and resets after the window', async () => {
    clock.t = 0
    const limited = build()
    for (let i = 0; i < 100; i++) expect((await from(limited, '1.1.1.1')).status).toBe(200)
    clock.t = 30_000

    const blocked = await from(limited, '1.1.1.1')
    expect(blocked.status).toBe(429)
    expect(blocked.headers.get('retry-after')).toBe('30')
    expect((await from(limited, '2.2.2.2')).status).toBe(200)

    clock.t = 60_000
    expect((await from(limited, '1.1.1.1')).status).toBe(200)
  })

  it('ignores x-forwarded-for', async () => {
    const limited = build()
    for (let i = 0; i < 100; i++)
      await limited.request('/x', {
        headers: { 'cf-connecting-ip': '4.4.4.4', 'x-forwarded-for': \`spoof-\${i}\` },
      })

    expect(
      (
        await limited.request('/x', {
          headers: { 'cf-connecting-ip': '4.4.4.4', 'x-forwarded-for': 'fresh' },
        })
      ).status,
    ).toBe(429)
  })

  it('does not limit requests without a client key', async () => {
    for (let i = 0; i < 101; i++) expect((await app.request('/health')).status).toBe(200)
  })
})
`,
    )
    await writeFile(
      join(app, 'src', 'rate-limit-config.test.ts'),
      `import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { getConfig } from './config'
import type { AppEnv } from './env'
import { createMemoryRateLimitStore } from './shared/adapters/memory-rate-limit.adapter'
import { rateLimit } from './shared/middleware/rate-limit.middleware'

const build = () =>
  new Hono<AppEnv>().use(rateLimit(createMemoryRateLimitStore())).get('/x', (c) => c.text('ok'))
const get = (target: ReturnType<typeof build>, env: object) =>
  target.request('/x', { headers: { 'cf-connecting-ip': '5.5.5.5' } }, env)

describe('rate limit config', () => {
  it('defaults to 100 per 60s and has no TRUST_PROXY', () => {
    const config = getConfig({})
    expect(config).toMatchObject({ rateLimitMax: 100, rateLimitWindowMs: 60000 })
    expect(config).not.toHaveProperty('trustProxy')
  })

  it('treats empty values as unset', () => {
    expect(getConfig({ RATE_LIMIT_MAX: '', RATE_LIMIT_WINDOW_MS: ' ' })).toMatchObject({
      rateLimitMax: 100,
      rateLimitWindowMs: 60000,
    })
  })

  it('limits by RATE_LIMIT_MAX from the bindings', async () => {
    const limited = build()
    const env = { RATE_LIMIT_MAX: '2' }

    expect((await get(limited, env)).status).toBe(200)
    expect((await get(limited, env)).status).toBe(200)
    expect((await get(limited, env)).status).toBe(429)
  })

  it.each([
    ['RATE_LIMIT_MAX', 'abc'],
    ['RATE_LIMIT_MAX', '0'],
    ['RATE_LIMIT_MAX', '-1'],
    ['RATE_LIMIT_WINDOW_MS', 'abc'],
    ['RATE_LIMIT_WINDOW_MS', '0'],
  ])('rejects %s=%s', (name, value) => {
    expect(() => getConfig({ [name]: value })).toThrow(
      new RegExp(\`Invalid environment[\\\\s\\\\S]*\${name}\`),
    )
  })
})
`,
    )
    await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], { cwd: app, env })
    await run('npm', ['run', 'typecheck'], { cwd: app, env })
    const tested = await run('npm', ['test'], { cwd: app, env })
    expect(tested.stdout).not.toContain('failed')
  })

  it('v0.2 full stack: crud resource with CORS, 429 and log line through every middleware', {
    timeout: 180_000,
  }, async () => {
    const generated = await runCli(
      ['kivo', 'g', 'resource', 'products', '--entity', 'product', '--crud'],
      {
        cwd: app,
      },
    )
    expect(generated.code, generated.stderr).toBe(0)
    const manifest = JSON.parse(await readFile(join(app, '.kivo', 'manifest.json'), 'utf8'))
    expect(manifest.runtime).toBe('cloudflare-workers')
    expect(Object.keys(manifest.capabilities).sort()).toEqual([
      'config',
      'cors',
      'logger',
      'rate-limit',
    ])
    await writeFile(
      join(app, 'src', 'full-stack.test.ts'),
      `import { describe, expect, it, vi } from 'vitest'
import { app } from './app'

const origin = 'https://example.com'
const bindings = { CORS_ORIGINS: origin, RATE_LIMIT_MAX: '2' }
const hit = (ip: string, env: object = bindings) =>
  app.request('/products', { headers: { origin, 'cf-connecting-ip': ip } }, env)

describe('v0.2 full stack', () => {
  it('serves the resource with cors, limits with 429 and logs every request', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    const first = await hit('1.1.1.1')
    expect(first.status).toBe(200)
    expect(first.headers.get('access-control-allow-origin')).toBe(origin)
    expect(await first.json()).toEqual([])
    expect((await hit('1.1.1.1')).status).toBe(200)
    const limited = await hit('1.1.1.1')
    expect(limited.status).toBe(429)
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1)
    expect(limited.headers.get('access-control-allow-origin')).toBe(origin)
    expect((await hit('2.2.2.2')).status).toBe(200)
    const entries = info.mock.calls.map((call) => JSON.parse(call[0] as string))
    info.mockRestore()
    expect(entries.map((entry) => entry.status)).toEqual([200, 200, 429, 200])
    expect(entries[2]).toMatchObject({ level: 'info', message: 'request', method: 'GET', path: '/products' })
    expect(entries[0].durationMs).toBeGreaterThanOrEqual(0)
    expect(typeof entries[0].time).toBe('string')
  })

  it('rejects an invalid environment', async () => {
    const response = await hit('3.3.3.3', { APP_ENV: 'nope' })
    expect(response.status).toBe(500)
  })
})
`,
    )
    await run(
      join(app, 'node_modules', '.bin', 'biome'),
      ['check', '--write', 'src/full-stack.test.ts'],
      { cwd: app, env },
    )
    await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], { cwd: app, env })
    await run('npm', ['run', 'typecheck'], { cwd: app, env })
    const tested = await run('npm', ['test'], { cwd: app, env })
    expect(tested.stdout).not.toContain('failed')
  })

  it('adds clerk auth and answers 401 without a token, 200 with a valid one on a protected resource', {
    timeout: 240_000,
  }, async () => {
    await exerciseAuth(app, 'cloudflare-workers', env)
  })

  it('adds openapi on top of auth and keeps every route, security and hc inference', {
    timeout: 300_000,
  }, async () => {
    const added = await runCli(['kivo', 'add', 'openapi', '--provider', 'zod-openapi'], {
      cwd: app,
    })
    expect(added.code, added.stderr + added.stdout).toBe(0)
    await run(
      'npm',
      [
        'install',
        '--no-audit',
        '--no-fund',
        `@hono/zod-openapi@${versions.honoZodOpenapi}`,
        `@hono/swagger-ui@${versions.honoSwaggerUi}`,
      ],
      { cwd: app, env },
    )
    await writeFile(
      join(app, 'src', 'rpc-types.ts'),
      `import { hc } from 'hono/client'
import type { AppType } from './app'

const client = hc<AppType>('http://localhost')

export const list = client.products.$get
export const get = client.products[':id'].$get
export const create = client.products.$post
export const update = client.products[':id'].$patch
export const remove = client.products[':id'].$delete
export const notes = client.notes.$get
export const note = client.notes[':id'].$delete
export const health = client.health.$get

// @ts-expect-error
export const missing = client.missing.$get
`,
    )
    await writeFile(
      join(app, 'src', 'openapi.test.ts'),
      `import { describe, expect, it } from 'vitest'
import { app } from './app'

type Operation = { responses: Record<string, unknown>; security?: unknown }
type Document = {
  openapi: string
  info: { title: string; version: string }
  paths: Record<string, Record<string, Operation>>
  components: { securitySchemes: Record<string, unknown> }
}

const bearer = [{ bearer: [] }]

describe('openapi', () => {
  it('serves a valid document with security on protected resources only', async () => {
    const response = await app.request('/openapi.json')
    expect(response.status).toBe(200)
    const document = (await response.json()) as Document
    expect(document.openapi).toMatch(/^3\\./)
    expect(document.info).toEqual({ title: 'my-api', version: '0.0.0' })
    expect(Object.keys(document.paths).sort()).toEqual(['/notes', '/notes/{id}', '/products', '/products/{id}'])
    expect(document.components.securitySchemes.bearer).toEqual({ type: 'http', scheme: 'bearer' })
    for (const operations of Object.values(document.paths)) {
      for (const operation of Object.values(operations)) {
        expect(Object.keys(operation.responses).length).toBeGreaterThan(0)
      }
    }
    const byId = document.paths['/products/{id}'] ?? {}
    expect(Object.keys(byId).sort()).toEqual(['delete', 'get', 'patch'])
    expect(Object.keys(byId.get?.responses ?? {})).toEqual(['200', '400', '404'])
    expect(byId.get?.security).toBeUndefined()
    for (const path of ['/notes', '/notes/{id}']) {
      for (const operation of Object.values(document.paths[path] ?? {})) {
        expect(operation.security).toEqual(bearer)
        expect(Object.keys(operation.responses)).toContain('401')
      }
    }
  })

  it('serves swagger ui at /docs', async () => {
    const response = await app.request('/docs')
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/html')
    expect(await response.text()).toContain('/openapi.json')
  })
})
`,
    )
    await run(
      join(app, 'node_modules', '.bin', 'biome'),
      ['check', '--write', 'src/openapi.test.ts', 'src/rpc-types.ts'],
      { cwd: app, env },
    )
    await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], { cwd: app, env })
    await run('npm', ['run', 'typecheck'], { cwd: app, env })
    const tested = await run('npm', ['test'], { cwd: app, env })
    expect(tested.stdout).not.toContain('failed')
  })

  describe('workos auth', () => {
    it('swaps clerk to workos and answers 401 without a token, 200 with a valid one on a protected resource', {
      timeout: 240_000,
    }, async () => {
      await exerciseWorkos(app, 'cloudflare-workers', env)
    })
  })

  it('serves /health under wrangler dev', { timeout: 120_000 }, async () => {
    const port = await freePort()
    const inspectorPort = await freePort()
    dev = startDev(
      wrangler,
      [
        'dev',
        '--ip',
        '127.0.0.1',
        '--port',
        String(port),
        '--inspector-port',
        String(inspectorPort),
      ],
      app,
    )

    try {
      const response = await waitForHealth(`http://127.0.0.1:${port}/health`, dev, 60_000)

      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ status: 'ok' })
    } finally {
      await stopDev(dev)
    }
  })

  it('passes wrangler deploy --dry-run', { timeout: 120_000 }, async () => {
    const outdir = join(root as string, 'out')
    await run(wrangler, ['deploy', '--dry-run', '--outdir', outdir], { cwd: app, env })
  })
})

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')(
  'generated app with drizzle-d1 (integration)',
  () => {
    let root: string | undefined
    let app: string
    let dev: Dev | undefined

    beforeAll(async () => {
      root = await mkdtemp(join(tmpdir(), 'kivo-d1-test-'))
      const created = await runCli(
        ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git'],
        { cwd: root },
      )
      expect(created.code).toBe(0)
      app = join(root, 'my-api')
      await run('npm', ['install', '--no-audit', '--no-fund'], { cwd: app, env })
    }, 300_000)

    afterAll(async () => {
      await stopDev(dev)
      if (root) await rm(root, { recursive: true, force: true })
    })

    it('adds db, generates a d1 resource, passes its tests against local D1 and serves CRUD', {
      timeout: 420_000,
    }, async () => {
      for (const args of [
        ['add', 'config', '--provider', 'zod'],
        ['add', 'db', '--provider', 'drizzle-d1'],
        ['g', 'resource', 'products', '--entity', 'product', '--crud', '--adapter', 'db'],
      ]) {
        const result = await runCli(['kivo', ...args], { cwd: app })
        expect(result.code, result.stderr).toBe(0)
      }
      await run(
        'npm',
        ['install', '--no-audit', '--no-fund', `drizzle-orm@${versions.drizzleOrm}`],
        { cwd: app, env },
      )
      await run(
        'npm',
        [
          'install',
          '--no-audit',
          '--no-fund',
          '-D',
          `drizzle-kit@${versions.drizzleKit}`,
          `miniflare@${versions.miniflare}`,
        ],
        { cwd: app, env },
      )
      const wranglerPath = join(app, 'wrangler.jsonc')
      const wranglerConfig = JSON.parse(await readFile(wranglerPath, 'utf8'))
      wranglerConfig.d1_databases = [
        {
          binding: 'DB',
          database_name: 'my-api',
          database_id: '00000000-0000-0000-0000-000000000000',
          migrations_dir: 'drizzle',
        },
      ]
      await writeFile(wranglerPath, `${JSON.stringify(wranglerConfig, null, 2)}\n`)
      await run('npm', ['run', 'cf-typegen'], { cwd: app, env })

      await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], { cwd: app, env })
      await run('npm', ['run', 'typecheck'], { cwd: app, env })
      const tested = await run('npm', ['test'], { cwd: app, env })
      expect(tested.stdout).not.toContain('failed')
      expect(tested.stdout).toContain('27 passed')

      await run('npx', ['drizzle-kit', 'generate'], { cwd: app, env })
      const wrangler = join(app, 'node_modules', '.bin', 'wrangler')
      await run(wrangler, ['d1', 'migrations', 'apply', 'DB', '--local'], { cwd: app, env })

      const port = await freePort()
      dev = startDev(
        wrangler,
        [
          'dev',
          '--ip',
          '127.0.0.1',
          '--port',
          String(port),
          '--inspector-port',
          String(await freePort()),
        ],
        app,
      )
      try {
        const base = `http://127.0.0.1:${port}`
        await waitForHealth(`${base}/health`, dev, 60_000)
        const send = (path: string, method: string, body?: unknown) =>
          fetch(`${base}${path}`, {
            method,
            headers: { 'content-type': 'application/json' },
            body: body === undefined ? undefined : JSON.stringify(body),
          })
        const created = await send('/products', 'POST', { name: 'first' })
        expect(created.status).toBe(201)
        const item = (await created.json()) as { id: string; name: string }
        expect(item).toEqual({ id: expect.any(String), name: 'first' })
        expect(await (await fetch(`${base}/products/${item.id}`)).json()).toEqual(item)
        expect(await (await fetch(`${base}/products`)).json()).toEqual([item])
        const updated = await send(`/products/${item.id}`, 'PATCH', { name: 'renamed' })
        expect(await updated.json()).toEqual({ id: item.id, name: 'renamed' })
        expect((await send(`/products/${item.id}`, 'DELETE')).status).toBe(204)
        expect((await send(`/products/${item.id}`, 'DELETE')).status).toBe(404)
        expect(await (await fetch(`${base}/products`)).json()).toEqual([])
      } finally {
        await stopDev(dev)
      }
    })
  },
)

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')(
  'generated app with better-auth on drizzle-d1 (integration)',
  () => {
    let root: string | undefined
    let app: string
    let dev: Dev | undefined

    beforeAll(async () => {
      root = await mkdtemp(join(tmpdir(), 'kivo-better-auth-d1-test-'))
      const created = await runCli(
        ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git'],
        { cwd: root },
      )
      expect(created.code).toBe(0)
      app = join(root, 'my-api')
      await run('npm', ['install', '--no-audit', '--no-fund'], { cwd: app, env })
    }, 300_000)

    afterAll(async () => {
      await stopDev(dev)
      if (root) await rm(root, { recursive: true, force: true })
    })

    it('signs up and in under wrangler dev, answers 401 then 200 on a protected resource', {
      timeout: 420_000,
    }, async () => {
      for (const args of [
        ['add', 'config', '--provider', 'zod'],
        ['add', 'db', '--provider', 'drizzle-d1'],
        ['add', 'auth', '--provider', 'better-auth'],
        ['g', 'resource', 'notes', '--crud', '--protected'],
      ]) {
        const result = await runCli(['kivo', ...args], { cwd: app })
        expect(result.code, result.stderr).toBe(0)
      }
      await run(
        'npm',
        [
          'install',
          '--no-audit',
          '--no-fund',
          `better-auth@${versions.betterAuth}`,
          `drizzle-orm@${versions.drizzleOrm}`,
        ],
        { cwd: app, env },
      )
      await run(
        'npm',
        [
          'install',
          '--no-audit',
          '--no-fund',
          '-D',
          `drizzle-kit@${versions.drizzleKit}`,
          `miniflare@${versions.miniflare}`,
        ],
        { cwd: app, env },
      )
      const wranglerPath = join(app, 'wrangler.jsonc')
      const wranglerConfig = JSON.parse(await readFile(wranglerPath, 'utf8'))
      wranglerConfig.compatibility_flags = ['nodejs_compat']
      wranglerConfig.d1_databases = [
        {
          binding: 'DB',
          database_name: 'my-api',
          database_id: '00000000-0000-0000-0000-000000000000',
          migrations_dir: 'drizzle',
        },
      ]
      await writeFile(wranglerPath, `${JSON.stringify(wranglerConfig, null, 2)}\n`)
      await run('npm', ['run', 'cf-typegen'], { cwd: app, env })

      await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], { cwd: app, env })
      await run('npm', ['run', 'typecheck'], { cwd: app, env }).catch((error) => {
        throw new Error(`${error.stdout}${error.stderr}`)
      })
      const tested = await run('npm', ['test'], { cwd: app, env })
      expect(tested.stdout).not.toContain('failed')

      await run('npx', ['drizzle-kit', 'generate'], { cwd: app, env })
      const [migration] = (await readdir(join(app, 'drizzle'))).filter((name) =>
        name.endsWith('.sql'),
      )
      const sql = await readFile(join(app, 'drizzle', migration as string), 'utf8')
      for (const table of ['user', 'session', 'account', 'verification']) {
        expect(sql).toContain(`CREATE TABLE \`${table}\``)
      }
      const wrangler = join(app, 'node_modules', '.bin', 'wrangler')
      await run(wrangler, ['d1', 'migrations', 'apply', 'DB', '--local'], { cwd: app, env })

      const port = await freePort()
      dev = startDev(
        wrangler,
        [
          'dev',
          '--ip',
          '127.0.0.1',
          '--port',
          String(port),
          '--inspector-port',
          String(await freePort()),
        ],
        app,
      )
      try {
        const base = `http://127.0.0.1:${port}`
        await waitForHealth(`${base}/health`, dev, 60_000)
        await exerciseBetterAuth(base)
      } finally {
        await stopDev(dev)
      }
    })
  },
)

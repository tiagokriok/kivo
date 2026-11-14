import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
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

const isDead = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null

async function waitForHealth(url: string, child: ChildProcess, output: () => string) {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (isDead(child)) throw new Error(`server exited early\n${output()}`)
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(5000) })
      if (response.status === 200) return response
    } catch {}
    await setTimeout(250)
  }
  throw new Error(`timed out waiting for ${url}\n${output()}`)
}

async function boot(app: string, script: 'dev' | 'start') {
  const port = await freePort()
  const child = spawn('npm', ['run', script], {
    cwd: app,
    env: { ...env, PORT: String(port) },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let buffer = ''
  const collect = (chunk: Buffer) => {
    buffer = `${buffer}${chunk}`.slice(-4000)
  }
  child.stdout?.on('data', collect)
  child.stderr?.on('data', collect)
  try {
    const response = await waitForHealth(`http://127.0.0.1:${port}/health`, child, () => buffer)
    return await response.json()
  } finally {
    if (!isDead(child)) {
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL')
      } catch {}
      await exited
    }
  }
}

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')(
  'generated node app (integration)',
  () => {
    let root: string | undefined
    let app: string

    beforeAll(async () => {
      root = await mkdtemp(join(tmpdir(), 'kivo-node-test-'))
      const created = await runCli(
        ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', '--runtime', 'node'],
        { cwd: root },
      )
      expect(created.code).toBe(0)
      app = join(root, 'my-api')
      await run('npm', ['install', '--no-audit', '--no-fund'], { cwd: app, env })
    }, 300_000)

    afterAll(async () => {
      if (root) await rm(root, { recursive: true, force: true })
    })

    it('typechecks, lints and passes its own tests', { timeout: 120_000 }, async () => {
      await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], { cwd: app, env })
      await run('npm', ['run', 'typecheck'], { cwd: app, env })
      const tested = await run('npm', ['test'], { cwd: app, env })
      expect(tested.stdout).toContain('1 passed')
    })

    it('generates working code on the node runtime', { timeout: 180_000 }, async () => {
      for (const args of [
        ['g', 'module', 'orders'],
        ['g', 'controller', 'orders'],
        ['g', 'resource', 'products', '--entity', 'product', '--crud'],
        ['g', 'adapter', 'products/pg-product-repository', '--port', 'product-repository'],
      ]) {
        const generated = await runCli(['kivo', ...args], { cwd: app })
        expect(generated.code, generated.stderr).toBe(0)
      }
      await writeFile(
        join(app, 'src', 'products.test.ts'),
        `import { describe, expect, it } from 'vitest'
import { app } from './app'

describe('products', () => {
  it('lists an empty collection', async () => {
    const response = await app.request('/products')

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual([])
  })
})
`,
      )
      await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], { cwd: app, env })
      await run('npm', ['run', 'typecheck'], { cwd: app, env })
      const tested = await run('npm', ['test'], { cwd: app, env })
      expect(tested.stdout).not.toContain('failed')
    })

    it('adds cors and serves its headers', { timeout: 120_000 }, async () => {
      const added = await runCli(['kivo', 'add', 'cors', '--provider', 'hono'], { cwd: app })
      expect(added.code, added.stderr).toBe(0)
      await writeFile(
        join(app, 'src', 'cors.test.ts'),
        `import { describe, expect, it } from 'vitest'
import { app } from './app'

describe('cors', () => {
  it('sets the allow-origin header', async () => {
    const response = await app.request('/health', { headers: { Origin: 'https://example.com' } })
    expect(response.headers.get('access-control-allow-origin')).toBe('*')
  })
})
`,
      )
      await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], { cwd: app, env })
      await run('npm', ['run', 'typecheck'], { cwd: app, env })
      const tested = await run('npm', ['test'], { cwd: app, env })
      expect(tested.stdout).not.toContain('failed')
    })

    it('adds config, reads cors origins from it and rejects invalid env', {
      timeout: 120_000,
    }, async () => {
      const added = await runCli(['kivo', 'add', 'config', '--provider', 'zod'], { cwd: app })
      expect(added.code, added.stderr).toBe(0)
      await writeFile(
        join(app, 'src', 'config.test.ts'),
        `import { afterEach, describe, expect, it, vi } from 'vitest'
import { getConfig } from './config'

const origin = 'https://example.com'

describe('config', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  it('defaults cors origins to *', () => {
    expect(getConfig({}).corsOrigins).toEqual(['*'])
  })

  it('falls back to * for blank origins', () => {
    expect(getConfig({ CORS_ORIGINS: ' , ' }).corsOrigins).toEqual(['*'])
    expect(getConfig({ CORS_ORIGINS: '' }).corsOrigins).toEqual(['*'])
  })

  it('reads cors origins from process.env', async () => {
    vi.stubEnv('CORS_ORIGINS', 'https://a.com, https://example.com')
    vi.resetModules()
    const { app } = await import('./app')
    const allowed = await app.request('/health', { headers: { Origin: origin } })
    const denied = await app.request('/health', { headers: { Origin: 'https://evil.com' } })

    expect(allowed.headers.get('access-control-allow-origin')).toBe(origin)
    expect(denied.headers.get('access-control-allow-origin')).not.toBe('https://evil.com')
  })

  it('fails at boot with a clear message on invalid env', async () => {
    expect(() => getConfig({ APP_ENV: 'nope' })).toThrow(/Invalid environment[\\s\\S]*APP_ENV/)
    vi.stubEnv('APP_ENV', 'nope')
    vi.resetModules()
    await expect(import('./app')).rejects.toThrow(/Invalid environment[\\s\\S]*APP_ENV/)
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

    it('swaps logger to pino and logs structured request and error lines', {
      timeout: 180_000,
    }, async () => {
      await run('npm', ['install', '--no-audit', '--no-fund', `pino@${versions.pino}`], {
        cwd: app,
        env,
      })
      const swapped = await runCli(['kivo', 'add', 'logger', '--provider', 'pino'], { cwd: app })
      expect(swapped.code, swapped.stderr).toBe(0)
      expect(existsSync(join(app, 'src/shared/adapters/console-logger.adapter.ts'))).toBe(false)
      expect(existsSync(join(app, 'src/shared/ports/logger.port.ts'))).toBe(true)
      await rm(join(app, 'src', 'logger.test.ts'))
      await writeFile(
        join(app, 'src', 'pino-logger.test.ts'),
        `import { Writable } from 'node:stream'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { app } from './app'
import type { AppEnv } from './env'
import { createPinoLogger } from './shared/adapters/pino-logger.adapter'
import { requestLogger } from './shared/middleware/logger.middleware'

const capture = () => {
  const lines: Record<string, unknown>[] = []
  const raw: string[] = []
  const stream = new Writable({
    write(chunk, _encoding, done) {
      for (const line of String(chunk).split('\\n')) {
        if (line.startsWith('{')) {
          raw.push(line)
          lines.push(JSON.parse(line))
        }
      }
      done()
    },
  })
  return { lines, raw, stream }
}

describe('pino logger', () => {
  it('is wired in the generated app with the default destination', async () => {
    expect((await app.request('/health')).status).toBe(200)
  })

  it('logs one JSON line per request', async () => {
    const out = capture()
    const logged = new Hono<AppEnv>()
      .use(requestLogger(createPinoLogger(out.stream)))
      .get('/health', (c) => c.text('ok'))

    await logged.request('/health')

    expect(out.lines).toHaveLength(1)
    expect(out.lines[0]).toMatchObject({
      level: 'info',
      message: 'request',
      method: 'GET',
      path: '/health',
      status: 200,
    })
    expect(Number.isNaN(Date.parse(out.lines[0]?.time as string))).toBe(false)
  })

  it('serializes errors with pino std serializers', () => {
    const out = capture()

    createPinoLogger(out.stream).error('boom', { err: new TypeError('bad') })

    expect(out.lines[0]).toMatchObject({
      level: 'error',
      message: 'boom',
      err: { type: 'TypeError', message: 'bad', stack: expect.any(String) },
    })
  })

  it('serializes nested errors and bigints like the console adapter', () => {
    const out = capture()

    createPinoLogger(out.stream).warn('nested', {
      ctx: { cause: new RangeError('deep') },
      list: [new Error('item')],
      big: 10n,
    })

    expect(out.lines[0]).toMatchObject({
      ctx: { cause: { name: 'RangeError', message: 'deep', stack: expect.any(String) } },
      list: [{ name: 'Error', message: 'item', stack: expect.any(String) }],
      big: '10',
    })
  })

  it('survives circular fields', () => {
    const out = capture()
    const circular: Record<string, unknown> = {}
    circular.self = circular

    createPinoLogger(out.stream).info('loop', { circular })

    expect(out.lines).toHaveLength(1)
  })

  it('never lets fields override level, time or message', () => {
    const out = capture()

    createPinoLogger(out.stream).info('real', { level: 'fatal', time: 'x', message: 'fake', a: 1 })

    expect(out.raw[0]?.match(/"level"/g)).toHaveLength(1)
    expect(out.raw[0]?.match(/"time"/g)).toHaveLength(1)
    expect(out.raw[0]?.match(/"message"/g)).toHaveLength(1)
    expect(out.lines[0]).toMatchObject({ level: 'info', message: 'real', a: 1 })
  })

  it('normalizes LOG_LEVEL and falls back to info when invalid', () => {
    const previous = process.env.LOG_LEVEL
    try {
      process.env.LOG_LEVEL = ' WARN '
      const warnOnly = capture()
      const quiet = createPinoLogger(warnOnly.stream)
      quiet.info('hidden')
      quiet.warn('shown')
      expect(warnOnly.lines.map((line) => line.message)).toEqual(['shown'])

      for (const invalid of ['verbose', 'fatal', '', 'trace']) {
        process.env.LOG_LEVEL = invalid
        const out = capture()
        const logger = createPinoLogger(out.stream)
        logger.debug('hidden')
        logger.info('shown')
        expect(out.lines.map((line) => line.message)).toEqual(['shown'])
      }
    } finally {
      if (previous === undefined) delete process.env.LOG_LEVEL
      else process.env.LOG_LEVEL = previous
    }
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
    .use(
      rateLimit(createMemoryRateLimitStore({ now: () => clock.t }), {
        trustProxy: true,
        now: () => clock.t,
      }),
    )
    .get('/x', (c) => c.text('ok'))
const from = (target: ReturnType<typeof build>, ip: string) =>
  target.request('/x', { headers: { 'x-forwarded-for': ip } })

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

  it('keys on the right-most forwarded address so a spoofed prefix does not help', async () => {
    const limited = build()
    for (let i = 0; i < 100; i++) await from(limited, \`spoof-\${i}, 3.3.3.3\`)

    expect((await from(limited, 'spoof-new, 3.3.3.3')).status).toBe(429)
  })

  it('does not limit requests without a client key', async () => {
    for (let i = 0; i < 101; i++) expect((await app.request('/health')).status).toBe(200)
  })
})
`,
      )
      await writeFile(
        join(app, 'src', 'rate-limit-config.test.ts'),
        `import { afterEach, describe, expect, it, vi } from 'vitest'
import { getConfig } from './config'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
})

describe('rate limit config', () => {
  it('defaults to 100 per 60s without trusting the proxy', () => {
    expect(getConfig({})).toMatchObject({
      rateLimitMax: 100,
      rateLimitWindowMs: 60000,
      trustProxy: false,
    })
  })

  it('parses env values and TRUST_PROXY spellings', () => {
    expect(
      getConfig({ RATE_LIMIT_MAX: '5', RATE_LIMIT_WINDOW_MS: '1000', TRUST_PROXY: '1' }),
    ).toMatchObject({ rateLimitMax: 5, rateLimitWindowMs: 1000, trustProxy: true })
    expect(getConfig({ TRUST_PROXY: 'true' }).trustProxy).toBe(true)
    expect(getConfig({ TRUST_PROXY: '0' }).trustProxy).toBe(false)
    expect(getConfig({ TRUST_PROXY: 'false' }).trustProxy).toBe(false)
    expect(getConfig({ TRUST_PROXY: ' TRUE ' }).trustProxy).toBe(true)
    expect(getConfig({ TRUST_PROXY: 'False' }).trustProxy).toBe(false)
  })

  it('treats empty values as unset', () => {
    expect(
      getConfig({ RATE_LIMIT_MAX: '', RATE_LIMIT_WINDOW_MS: ' ', TRUST_PROXY: '' }),
    ).toMatchObject({ rateLimitMax: 100, rateLimitWindowMs: 60000, trustProxy: false })
  })

  it.each([
    ['RATE_LIMIT_MAX', 'abc'],
    ['RATE_LIMIT_MAX', '0'],
    ['RATE_LIMIT_MAX', '-1'],
    ['RATE_LIMIT_WINDOW_MS', 'abc'],
    ['RATE_LIMIT_WINDOW_MS', '0'],
    ['TRUST_PROXY', 'yes'],
  ])('rejects %s=%s', (name, value) => {
    expect(() => getConfig({ [name]: value })).toThrow(
      new RegExp(\`Invalid environment[\\\\s\\\\S]*\${name}\`),
    )
  })

  it('limits by RATE_LIMIT_MAX and honours TRUST_PROXY', async () => {
    vi.stubEnv('RATE_LIMIT_MAX', '2')
    vi.stubEnv('TRUST_PROXY', 'true')
    vi.resetModules()
    const { app } = await import('./app')
    const get = () => app.request('/health', { headers: { 'x-forwarded-for': '9.9.9.9' } })

    expect((await get()).status).toBe(200)
    expect((await get()).status).toBe(200)
    expect((await get()).status).toBe(429)
  })

  it('fails at boot on an invalid RATE_LIMIT_MAX', async () => {
    vi.stubEnv('RATE_LIMIT_MAX', '0')
    vi.resetModules()
    await expect(import('./app')).rejects.toThrow(/Invalid environment[\\s\\S]*RATE_LIMIT_MAX/)
  })
})
`,
      )
      await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], { cwd: app, env })
      await run('npm', ['run', 'typecheck'], { cwd: app, env })
      const tested = await run('npm', ['test'], { cwd: app, env })
      expect(tested.stdout).not.toContain('failed')
    })

    it('v0.2 full stack: boots with env, CORS on 200 and 429, pino log lines, invalid env exits', {
      timeout: 180_000,
    }, async () => {
      const stop = async (child: ChildProcess) => {
        if (isDead(child)) return
        const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
        try {
          if (child.pid) process.kill(-child.pid, 'SIGKILL')
        } catch {}
        await exited
      }
      const start = async (extra: Record<string, string>) => {
        const port = await freePort()
        const child = spawn('npm', ['run', 'dev'], {
          cwd: app,
          env: { ...env, PORT: String(port), ...extra },
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        let buffer = ''
        const collect = (chunk: Buffer) => {
          buffer += chunk
        }
        child.stdout?.on('data', collect)
        child.stderr?.on('data', collect)
        return { port, child, output: () => buffer }
      }

      const server = await start({
        CORS_ORIGINS: 'https://example.com',
        RATE_LIMIT_MAX: '2',
        TRUST_PROXY: 'true',
      })
      try {
        await waitForHealth(`http://127.0.0.1:${server.port}/health`, server.child, server.output)
        const hit = (ip: string) =>
          fetch(`http://127.0.0.1:${server.port}/products`, {
            headers: { origin: 'https://example.com', 'x-forwarded-for': ip },
          })
        const first = await hit('7.7.7.7')
        expect(first.status).toBe(200)
        expect(first.headers.get('access-control-allow-origin')).toBe('https://example.com')
        expect(await first.json()).toEqual([])
        expect((await hit('7.7.7.7')).status).toBe(200)
        const limited = await hit('7.7.7.7')
        expect(limited.status).toBe(429)
        expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1)
        expect(limited.headers.get('access-control-allow-origin')).toBe('https://example.com')
        expect((await hit('8.8.8.8')).status).toBe(200)

        const deadline = Date.now() + 10_000
        const entries = () =>
          server
            .output()
            .split('\n')
            .filter((line) => line.startsWith('{'))
            .map((line) => JSON.parse(line))
            .filter((entry) => entry.message === 'request' && entry.path === '/products')
        while (entries().length < 4 && Date.now() < deadline) await setTimeout(100)
        const logged = entries()
        expect(logged.map((entry) => entry.status)).toEqual([200, 200, 429, 200])
        expect(logged[0]).toMatchObject({ level: 'info', message: 'request', method: 'GET' })
        expect(logged[0].durationMs).toBeGreaterThanOrEqual(0)
        expect(typeof logged[0].time).toBe('string')
      } finally {
        await stop(server.child)
      }

      const broken = await start({ APP_ENV: 'nope' })
      try {
        const deadline = Date.now() + 30_000
        while (!/Invalid environment/.test(broken.output()) && Date.now() < deadline) {
          await setTimeout(200)
        }
        expect(broken.output()).toMatch(/Invalid environment[\s\S]*APP_ENV/)
        await expect(
          fetch(`http://127.0.0.1:${broken.port}/health`, { signal: AbortSignal.timeout(2000) }),
        ).rejects.toThrow()
      } finally {
        await stop(broken.child)
      }
    })

    it('adds db with drizzle sqlite, swaps the products resource to it and serves CRUD from a real database', {
      timeout: 300_000,
    }, async () => {
      const added = await runCli(['kivo', 'add', 'db', '--provider', 'drizzle-sqlite'], {
        cwd: app,
      })
      expect(added.code, added.stderr).toBe(0)
      await run(
        'npm',
        [
          'install',
          '--no-audit',
          '--no-fund',
          `drizzle-orm@${versions.drizzleOrm}`,
          `better-sqlite3@${versions.betterSqlite3}`,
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
          `@types/better-sqlite3@${versions.typesBetterSqlite3}`,
        ],
        { cwd: app, env },
      )
      const swapped = await runCli(['kivo', 'g', 'resource', 'products', '--adapter', 'db'], {
        cwd: app,
      })
      expect(swapped.code, swapped.stderr).toBe(0)
      expect(swapped.stdout).toContain(
        'delete src/modules/products/adapters/outbound/in-memory-product-repository.adapter.ts',
      )
      await rm(join(app, 'src', 'products.test.ts'))
      const database = `file:${join(root as string, 'products.db')}`
      const withDb = { ...env, DATABASE_URL: database }
      await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], { cwd: app, env })
      await run('npm', ['run', 'typecheck'], { cwd: app, env })
      const tested = await run('npm', ['test'], { cwd: app, env })
      expect(tested.stdout).not.toContain('failed')
      expect(
        existsSync(
          join(
            app,
            'src/modules/products/adapters/outbound/drizzle-product-repository.adapter.test.ts',
          ),
        ),
      ).toBe(true)

      await run('npx', ['drizzle-kit', 'generate'], { cwd: app, env: withDb })
      await run('npx', ['drizzle-kit', 'migrate'], { cwd: app, env: withDb })

      const port = await freePort()
      const child = spawn('npm', ['run', 'dev'], {
        cwd: app,
        env: { ...withDb, PORT: String(port) },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let buffer = ''
      const collect = (chunk: Buffer) => {
        buffer = `${buffer}${chunk}`.slice(-4000)
      }
      child.stdout?.on('data', collect)
      child.stderr?.on('data', collect)
      try {
        const base = `http://127.0.0.1:${port}`
        await waitForHealth(`${base}/health`, child, () => buffer)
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
        if (!isDead(child)) {
          const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
          try {
            if (child.pid) process.kill(-child.pid, 'SIGKILL')
          } catch {}
          await exited
        }
      }

      const broken = spawn('npm', ['run', 'dev'], {
        cwd: app,
        env: { ...env, DATABASE_URL: 'postgres://localhost/x', PORT: String(await freePort()) },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let output = ''
      broken.stdout?.on('data', (chunk: Buffer) => {
        output += chunk
      })
      broken.stderr?.on('data', (chunk: Buffer) => {
        output += chunk
      })
      try {
        const deadline = Date.now() + 30_000
        while (!/Invalid environment/.test(output) && Date.now() < deadline) {
          await setTimeout(200)
        }
        expect(output).toMatch(/Invalid environment[\s\S]*DATABASE_URL/)
      } finally {
        try {
          if (broken.pid) process.kill(-broken.pid, 'SIGKILL')
        } catch {}
      }
    })

    it('adds clerk auth and answers 401 without a token, 200 with a valid one on a protected resource', {
      timeout: 240_000,
    }, async () => {
      await exerciseAuth(app, 'node', env)
      const generated = await runCli(
        ['kivo', 'g', 'resource', 'ledgers', '--adapter', 'db', '--protected', '--crud'],
        { cwd: app },
      )
      expect(generated.code, generated.stderr).toBe(0)
      await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], { cwd: app, env })
      await run('npm', ['run', 'typecheck'], { cwd: app, env })
      const tested = await run('npm', ['test'], { cwd: app, env })
      expect(tested.stdout).not.toContain('failed')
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
  export const ledgers = client.ledgers.$get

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
      expect(Object.keys(document.paths).sort()).toEqual(['/ledgers', '/ledgers/{id}', '/notes', '/notes/{id}', '/products', '/products/{id}'])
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
      for (const path of ['/ledgers', '/ledgers/{id}', '/notes', '/notes/{id}']) {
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
        await exerciseWorkos(app, 'node', env)
      })
    })

    it('serves /health under tsx dev', { timeout: 120_000 }, async () => {
      expect(await boot(app, 'dev')).toEqual({ status: 'ok' })
    })

    it('bundles with esbuild and serves /health from dist', { timeout: 120_000 }, async () => {
      await run('npm', ['run', 'build'], { cwd: app, env })
      expect(existsSync(join(app, 'dist', 'index.js'))).toBe(true)
      await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], { cwd: app, env })
      expect(await boot(app, 'start')).toEqual({ status: 'ok' })
    })
  },
)

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')(
  'generated node app with prisma (integration)',
  () => {
    let root: string | undefined
    let app: string

    beforeAll(async () => {
      root = await mkdtemp(join(tmpdir(), 'kivo-prisma-test-'))
      const created = await runCli(
        ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', '--runtime', 'node'],
        { cwd: root },
      )
      expect(created.code).toBe(0)
      app = join(root, 'my-api')
      await run('npm', ['install', '--no-audit', '--no-fund'], { cwd: app, env })
    }, 300_000)

    afterAll(async () => {
      if (root) await rm(root, { recursive: true, force: true })
    })

    it('adds db with prisma, generates a db resource and serves CRUD from a real database', {
      timeout: 400_000,
    }, async () => {
      for (const args of [
        ['add', 'config', '--provider', 'zod'],
        ['add', 'db', '--provider', 'prisma'],
        ['g', 'resource', 'products', '--entity', 'product', '--crud', '--adapter', 'db'],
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
          `@prisma/client@${versions.prisma}`,
          `@prisma/adapter-better-sqlite3@${versions.prisma}`,
        ],
        { cwd: app, env },
      )
      await run('npm', ['install', '--no-audit', '--no-fund', '-D', `prisma@${versions.prisma}`], {
        cwd: app,
        env,
      })
      const database = `file:${join(root as string, 'products.db')}`
      const withDb = { ...env, DATABASE_URL: database }
      await run('npx', ['prisma', 'generate'], { cwd: app, env: withDb })
      await run('npx', ['prisma', 'migrate', 'dev', '--name', 'init'], { cwd: app, env: withDb })
      const biomePath = join(app, 'biome.json')
      const biomeConfig = JSON.parse(await readFile(biomePath, 'utf8'))
      biomeConfig.files.includes.push('!src/shared/db/generated')
      await writeFile(biomePath, `${JSON.stringify(biomeConfig, null, 2)}\n`)
      await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], { cwd: app, env })
      await run('npm', ['run', 'typecheck'], { cwd: app, env })
      const tested = await run('npm', ['test'], { cwd: app, env })
      expect(tested.stdout).not.toContain('failed')
      expect(
        existsSync(
          join(
            app,
            'src/modules/products/adapters/outbound/prisma-product-repository.adapter.test.ts',
          ),
        ),
      ).toBe(true)

      const port = await freePort()
      const child = spawn('npm', ['run', 'dev'], {
        cwd: app,
        env: { ...withDb, PORT: String(port) },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let buffer = ''
      const collect = (chunk: Buffer) => {
        buffer = `${buffer}${chunk}`.slice(-4000)
      }
      child.stdout?.on('data', collect)
      child.stderr?.on('data', collect)
      try {
        const base = `http://127.0.0.1:${port}`
        await waitForHealth(`${base}/health`, child, () => buffer)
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
        if (!isDead(child)) {
          const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
          try {
            if (child.pid) process.kill(-child.pid, 'SIGKILL')
          } catch {}
          await exited
        }
      }
    })
  },
)

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')(
  'generated node app with better-auth (integration)',
  () => {
    let root: string | undefined
    let app: string
    const biome = () => join(app, 'node_modules', '.bin', 'biome')
    const install = (args: string[], dev = false) =>
      run('npm', ['install', '--no-audit', '--no-fund', ...(dev ? ['-D'] : []), ...args], {
        cwd: app,
        env,
      })
    const kivo = async (...args: string[]) => {
      const result = await runCli(['kivo', ...args], { cwd: app })
      expect(result.code, result.stderr).toBe(0)
    }
    const withServer = async (
      extra: Record<string, string>,
      check: (base: string) => Promise<void>,
    ) => {
      const port = await freePort()
      const child = spawn('npm', ['run', 'dev'], {
        cwd: app,
        env: { ...env, ...extra, PORT: String(port) },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let buffer = ''
      const collect = (chunk: Buffer) => {
        buffer = `${buffer}${chunk}`.slice(-4000)
      }
      child.stdout?.on('data', collect)
      child.stderr?.on('data', collect)
      try {
        const base = `http://127.0.0.1:${port}`
        await waitForHealth(`${base}/health`, child, () => buffer)
        await check(base)
      } finally {
        if (!isDead(child)) {
          const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
          try {
            if (child.pid) process.kill(-child.pid, 'SIGKILL')
          } catch {}
          await exited
        }
      }
    }

    beforeAll(async () => {
      root = await mkdtemp(join(tmpdir(), 'kivo-better-auth-test-'))
      const created = await runCli(
        ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', '--runtime', 'node'],
        { cwd: root },
      )
      expect(created.code).toBe(0)
      app = join(root, 'my-api')
      await run('npm', ['install', '--no-audit', '--no-fund'], { cwd: app, env })
    }, 300_000)

    afterAll(async () => {
      if (root) await rm(root, { recursive: true, force: true })
    })

    it('signs up and in on drizzle-sqlite, answers 401 then 200 on a protected resource', {
      timeout: 400_000,
    }, async () => {
      await kivo('add', 'config', '--provider', 'zod')
      await kivo('add', 'db', '--provider', 'drizzle-sqlite')
      await kivo('add', 'auth', '--provider', 'better-auth')
      await kivo('g', 'resource', 'notes', '--crud', '--protected')
      await install([
        `better-auth@${versions.betterAuth}`,
        `drizzle-orm@${versions.drizzleOrm}`,
        `better-sqlite3@${versions.betterSqlite3}`,
      ])
      await install(
        [
          `drizzle-kit@${versions.drizzleKit}`,
          `@types/better-sqlite3@${versions.typesBetterSqlite3}`,
        ],
        true,
      )
      await run(biome(), ['check', '.'], { cwd: app, env })
      await run('npm', ['run', 'typecheck'], { cwd: app, env })
      const tested = await run('npm', ['test'], { cwd: app, env })
      expect(tested.stdout).not.toContain('failed')

      const secretOf = async (extra: Record<string, string> = {}) =>
        (
          await run(
            'npx',
            [
              'tsx',
              '-e',
              "import { getConfig } from './src/config'; console.log(getConfig().betterAuthSecret)",
            ],
            { cwd: app, env: { ...env, ...extra } },
          )
        ).stdout.trim()
      const [first, second] = [await secretOf(), await secretOf()]
      expect(first.length).toBeGreaterThanOrEqual(32)
      expect(first).not.toBe(second)
      expect(await secretOf({ BETTER_AUTH_SECRET: 'x'.repeat(40) })).toBe('x'.repeat(40))

      const withDb = { ...env, DATABASE_URL: `file:${join(root as string, 'auth.db')}` }
      await run('npx', ['drizzle-kit', 'generate'], { cwd: app, env: withDb })
      const [migration] = (await readdir(join(app, 'drizzle'))).filter((name) =>
        name.endsWith('.sql'),
      )
      const sql = await readFile(join(app, 'drizzle', migration as string), 'utf8')
      for (const table of ['user', 'session', 'account', 'verification']) {
        expect(sql).toContain(`CREATE TABLE \`${table}\``)
      }
      await run('npx', ['drizzle-kit', 'migrate'], { cwd: app, env: withDb })

      await withServer({ DATABASE_URL: withDb.DATABASE_URL }, exerciseBetterAuth)
    })

    it('swaps the db to prisma and keeps auth working', { timeout: 400_000 }, async () => {
      await kivo('add', 'db', '--provider', 'prisma')
      await install([
        `@prisma/client@${versions.prisma}`,
        `@prisma/adapter-better-sqlite3@${versions.prisma}`,
      ])
      await install([`prisma@${versions.prisma}`], true)
      const database = `file:${join(root as string, 'auth-prisma.db')}`
      const withDb = { ...env, DATABASE_URL: database }
      await run('npx', ['prisma', 'generate'], { cwd: app, env: withDb })
      await run('npx', ['prisma', 'migrate', 'dev', '--name', 'init'], { cwd: app, env: withDb })
      const biomePath = join(app, 'biome.json')
      const biomeConfig = JSON.parse(await readFile(biomePath, 'utf8'))
      biomeConfig.files.includes.push('!src/shared/db/generated', '!drizzle')
      await writeFile(biomePath, `${JSON.stringify(biomeConfig, null, 2)}\n`)
      await run(biome(), ['check', '.'], { cwd: app, env })
      await run('npm', ['run', 'typecheck'], { cwd: app, env })
      await withServer({ DATABASE_URL: database }, exerciseBetterAuth)
    })

    it('typechecks on drizzle-postgres', { timeout: 300_000 }, async () => {
      await kivo('add', 'db', '--provider', 'drizzle-postgres')
      await install([`postgres@${versions.postgres}`])
      await install([`@electric-sql/pglite@${versions.pglite}`], true)
      await run(biome(), ['check', '.'], { cwd: app, env })
      await run('npm', ['run', 'typecheck'], { cwd: app, env })
    })
  },
)

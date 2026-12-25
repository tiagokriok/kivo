import { spawn } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { versions } from '../../packages/cli/src/versions.js'
import { installDeps } from '../helpers/install-deps.js'
import { runCli } from '../helpers/run-cli.js'
import { exerciseBetterAuth } from './better-auth-fixture.js'
import { env, freePort, isDead, run, waitForHealth } from './generated-node-app-fixture.js'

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
      await installDeps(app, { env })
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
      expect(tested.stdout).not.toMatch(/\d+ failed/)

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

      const production = {
        DATABASE_URL: withDb.DATABASE_URL,
        APP_ENV: 'production',
        BETTER_AUTH_SECRET: 'x'.repeat(40),
      }
      const signInAs = async (base: string, address: string) => {
        const response = await fetch(`${base}/api/auth/sign-in/email`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: base,
            'x-forwarded-for': address,
            'x-kivo-client-ip': address,
          },
          body: JSON.stringify({ email: 'ada@example.com', password: 'wrong-password-123' }),
        })
        return response.status
      }
      const attempts = async (base: string) => {
        const statuses: number[] = []
        for (let i = 1; i <= 6; i++) statuses.push(await signInAs(base, `203.0.113.${i}`))
        return statuses
      }
      await withServer(production, async (base) => {
        expect(await attempts(base), 'a spoofed address does not reset the limit').toContain(429)
      })
      await withServer({ ...production, TRUST_PROXY: 'true' }, async (base) => {
        expect(await attempts(base), 'clients behind a proxy are counted apart').not.toContain(429)
      })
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

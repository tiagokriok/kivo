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
  exerciseFullStack,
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

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')(
  'v0.3 full stack on workers (integration)',
  () => {
    let root: string | undefined
    let app: string
    let server: Server | undefined
    const install = (args: string[], dev = false) =>
      run('npm', ['install', '--no-audit', '--no-fund', ...(dev ? ['-D'] : []), ...args], {
        cwd: app,
        env,
      })

    beforeAll(async () => {
      root = await mkdtemp(join(tmpdir(), 'kivo-full-stack-workers-'))
      const created = await runCli(
        ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git'],
        { cwd: root },
      )
      expect(created.code).toBe(0)
      app = join(root, 'my-api')
      await installDeps(app, { env })
    }, 300_000)

    afterAll(async () => {
      await stopServer(server)
      if (root) await rm(root, { recursive: true, force: true })
    })

    it('runs config, logger, cors, rate-limit, db, better-auth, openapi and a protected db resource together', {
      timeout: 600_000,
    }, async () => {
      for (const args of [
        ['add', 'config', '--provider', 'zod'],
        ['add', 'logger', '--provider', 'console'],
        ['add', 'cors', '--provider', 'hono'],
        ['add', 'rate-limit', '--provider', 'memory'],
        ['add', 'db', '--provider', 'drizzle-d1'],
        ['add', 'auth', '--provider', 'better-auth'],
        ['add', 'openapi', '--provider', 'zod-openapi'],
        ['g', 'resource', 'notes', '--crud', '--adapter', 'db', '--protected'],
      ]) {
        const result = await runCli(['kivo', ...args], { cwd: app })
        expect(result.code, `${args.join(' ')}\n${result.stderr}`).toBe(0)
      }
      await install([
        `better-auth@${versions.betterAuth}`,
        `drizzle-orm@${versions.drizzleOrm}`,
        `@hono/zod-openapi@${versions.honoZodOpenapi}`,
        `@hono/swagger-ui@${versions.honoSwaggerUi}`,
      ])
      await install([`drizzle-kit@${versions.drizzleKit}`, `miniflare@${versions.miniflare}`], true)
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
      expect(tested.stdout).not.toMatch(/\d+ failed/)

      await run('npx', ['drizzle-kit', 'generate'], { cwd: app, env })
      const wrangler = join(app, 'node_modules', '.bin', 'wrangler')
      await run(wrangler, ['d1', 'migrations', 'apply', 'DB', '--local'], { cwd: app, env })

      const port = await freePort()
      server = startServer(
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
        env,
      )
      const base = `http://127.0.0.1:${port}`
      await waitForHealth(base, server)
      await exerciseFullStack(base)
    })
  },
)

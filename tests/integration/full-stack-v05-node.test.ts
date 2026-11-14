import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { capabilities } from '../../packages/cli/src/capabilities.js'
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
import {
  exerciseV05,
  startReceiver,
  startUpstream,
  terminateServer,
  v05Imports,
  v05JobFile,
  v05ListenerFile,
  v05Routes,
  v05Steps,
} from './full-stack-v05-fixture.js'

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

const failed = (error: { stdout?: string; stderr?: string }) =>
  new Error(`${error.stdout}${error.stderr}`)

const scheduleFile = `import { getCache } from '../shared/cache/client'

export async function runTick(env: object): Promise<void> {
  await getCache(env).set('ticked', true)
}
`

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')(
  'v0.5 full stack on node (integration)',
  () => {
    let root: string | undefined
    let app: string
    let server: Server | undefined
    let receiver: Awaited<ReturnType<typeof startReceiver>> | undefined
    let upstream: Awaited<ReturnType<typeof startUpstream>> | undefined
    const install = (args: string[], dev = false) =>
      run('npm', ['install', '--no-audit', '--no-fund', ...(dev ? ['-D'] : []), ...args], {
        cwd: app,
        env,
      })

    beforeAll(async () => {
      root = await mkdtemp(join(tmpdir(), 'kivo-full-stack-v05-node-'))
      receiver = await startReceiver()
      upstream = await startUpstream()
      const created = await runCli(
        ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', '--runtime', 'node'],
        { cwd: root },
      )
      expect(created.code).toBe(0)
      app = join(root, 'my-api')
      await installDeps(app, { env })
    }, 300_000)

    afterAll(async () => {
      await stopServer(server)
      await receiver?.close()
      await upstream?.close()
      if (root) await rm(root, { recursive: true, force: true })
    })

    it('runs the v0.4 stack with resilience, a named http client and telemetry together', {
      timeout: 600_000,
    }, async () => {
      if (!receiver || !upstream) throw new Error('resources not started')
      const steps = [
        ['add', 'config', '--provider', 'zod'],
        ['add', 'logger', '--provider', 'console'],
        ['add', 'cors', '--provider', 'hono'],
        ['add', 'rate-limit', '--provider', 'memory'],
        ['add', 'db', '--provider', 'drizzle-sqlite'],
        ['add', 'auth', '--provider', 'better-auth'],
        ['add', 'openapi', '--provider', 'zod-openapi'],
        ['add', 'events', '--provider', 'memory'],
        ['add', 'cache', '--provider', 'memory'],
        ['add', 'queue', '--provider', 'memory'],
        ['add', 'scheduler', '--provider', 'native'],
        ['add', 'mail', '--provider', 'smtp'],
        ['add', 'storage', '--provider', 'fs'],
        ['g', 'resource', 'notes', '--crud', '--adapter', 'db', '--protected'],
        ['g', 'listener', 'user-created'],
        ['g', 'job', 'send-welcome'],
        ['g', 'schedule', 'tick', '--cron', '*/5 * * * *'],
        ...v05Steps(upstream.url),
      ]
      for (const args of steps) {
        const result = await runCli(['kivo', ...args], { cwd: app })
        expect(result.code, `${args.join(' ')}\n${result.stderr}`).toBe(0)
      }
      for (const args of steps.slice(7)) {
        const rerun = await runCli(['kivo', ...args], { cwd: app })
        expect(rerun.code, args.join(' ')).toBe(0)
        expect(rerun.stdout, args.join(' ')).not.toMatch(/^(create|update|delete) /m)
      }

      const v05Dependencies = (
        [
          ['resilience', 'native'],
          ['http', 'fetch'],
          ['telemetry', 'otel'],
        ] as const
      ).flatMap(([name, provider]) => capabilities[name]?.providers[provider]?.dependencies ?? [])
      await install([
        `better-auth@${versions.betterAuth}`,
        `drizzle-orm@${versions.drizzleOrm}`,
        `better-sqlite3@${versions.betterSqlite3}`,
        `@hono/zod-openapi@${versions.honoZodOpenapi}`,
        `@hono/swagger-ui@${versions.honoSwaggerUi}`,
        `zod@${versions.zod}`,
        `croner@${versions.croner}`,
        `nodemailer@${versions.nodemailer}`,
        ...v05Dependencies,
      ]).catch((error) => {
        throw failed(error)
      })
      await install(
        [
          `drizzle-kit@${versions.drizzleKit}`,
          `@types/better-sqlite3@${versions.typesBetterSqlite3}`,
        ],
        true,
      )

      await writeFile(join(app, 'src/listeners/user-created.listener.ts'), v05ListenerFile)
      await writeFile(join(app, 'src/jobs/send-welcome.job.ts'), v05JobFile)
      await writeFile(join(app, 'src/schedules/tick.schedule.ts'), scheduleFile)
      const appPath = join(app, 'src/app.ts')
      const source = await readFile(appPath, 'utf8')
      const patched = `${v05Imports}${source}`.replace(".get('/health'", v05Routes(true))
      expect(patched).not.toBe(`${v05Imports}${source}`)
      await writeFile(appPath, patched)

      const biome = join(app, 'node_modules', '.bin', 'biome')
      await run(biome, ['check', '--write', 'src'], { cwd: app, env })
      await run(biome, ['check', '.'], { cwd: app, env }).catch((error) => {
        throw failed(error)
      })
      await run('npm', ['run', 'typecheck'], { cwd: app, env }).catch((error) => {
        throw failed(error)
      })
      await run('npm', ['test'], { cwd: app, env }).catch((error) => {
        throw failed(error)
      })

      const withDb = { ...env, DATABASE_URL: `file:${join(root as string, 'full-stack.db')}` }
      await run('npx', ['drizzle-kit', 'generate'], { cwd: app, env: withDb })
      await run('npx', ['drizzle-kit', 'migrate'], { cwd: app, env: withDb })

      const plainPort = await freePort()
      server = startServer('npm', ['run', 'dev'], app, { ...withDb, PORT: String(plainPort) })
      const plainBase = `http://127.0.0.1:${plainPort}`
      await waitForHealth(plainBase, server)
      await exerciseFullStack(plainBase)
      await stopServer(server)

      const port = await freePort()
      const traced = startServer(
        join(app, 'node_modules', '.bin', 'tsx'),
        ['src/index.ts'],
        app,
        {
          ...withDb,
          PORT: String(port),
          OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint,
          OTEL_SERVICE_NAME: 'integration-api',
        },
        40_000,
      )
      server = traced
      const base = `http://127.0.0.1:${port}`
      await waitForHealth(base, traced)
      await exerciseV05({
        base,
        server: traced,
        receiver,
        upstream,
        tick: async () => {
          expect((await fetch(`${base}/tick`)).status, traced.output()).toBe(200)
        },
        flush: () => terminateServer(traced),
      })
    })
  },
)

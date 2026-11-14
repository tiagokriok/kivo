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
  WRANGLER_SEND_METRICS: 'false',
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
  'v0.5 full stack on workers (integration)',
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
      root = await mkdtemp(join(tmpdir(), 'kivo-full-stack-v05-workers-'))
      receiver = await startReceiver()
      upstream = await startUpstream()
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
        ['add', 'db', '--provider', 'drizzle-d1'],
        ['add', 'auth', '--provider', 'better-auth'],
        ['add', 'openapi', '--provider', 'zod-openapi'],
        ['add', 'events', '--provider', 'memory'],
        ['add', 'cache', '--provider', 'kv'],
        ['add', 'queue', '--provider', 'cloudflare-queues'],
        ['add', 'scheduler', '--provider', 'native'],
        ['add', 'mail', '--provider', 'resend'],
        ['add', 'storage', '--provider', 'r2-binding'],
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
        `@hono/zod-openapi@${versions.honoZodOpenapi}`,
        `@hono/swagger-ui@${versions.honoSwaggerUi}`,
        `zod@${versions.zod}`,
        `croner@${versions.croner}`,
        ...v05Dependencies,
      ]).catch((error) => {
        throw failed(error)
      })
      await install(
        [
          `drizzle-kit@${versions.drizzleKit}`,
          `miniflare@${versions.miniflare}`,
          `@types/node@${versions.nodeTypes}`,
        ],
        true,
      )

      await writeFile(join(app, 'src/listeners/user-created.listener.ts'), v05ListenerFile)
      await writeFile(join(app, 'src/jobs/send-welcome.job.ts'), v05JobFile)
      await writeFile(join(app, 'src/schedules/tick.schedule.ts'), scheduleFile)
      const appPath = join(app, 'src/app.ts')
      const source = await readFile(appPath, 'utf8')
      const patched = `${v05Imports}${source}`.replace(".get('/health'", v05Routes(false))
      expect(patched).not.toBe(`${v05Imports}${source}`)
      await writeFile(appPath, patched)

      await writeFile(
        join(app, '.dev.vars'),
        [
          `OTEL_EXPORTER_OTLP_ENDPOINT=${receiver.endpoint}`,
          'OTEL_SERVICE_NAME=integration-api',
          '',
        ].join('\n'),
      )
      const wranglerPath = join(app, 'wrangler.jsonc')
      const wranglerConfig = JSON.parse(await readFile(wranglerPath, 'utf8'))
      wranglerConfig.compatibility_flags = ['nodejs_compat', 'nodejs_als']
      wranglerConfig.d1_databases = [
        {
          binding: 'DB',
          database_name: 'my-api',
          database_id: '00000000-0000-0000-0000-000000000000',
          migrations_dir: 'drizzle',
        },
      ]
      wranglerConfig.vars = { RESEND_API_KEY: 'key', MAIL_FROM: 'noreply@example.com' }
      wranglerConfig.kv_namespaces = [{ binding: 'CACHE', id: '00000000000000000000000000000000' }]
      wranglerConfig.r2_buckets = [{ binding: 'BUCKET', bucket_name: 'my-api' }]
      wranglerConfig.queues = {
        producers: [{ binding: 'QUEUE', queue: 'jobs' }],
        consumers: [{ queue: 'jobs', max_batch_size: 1, max_batch_timeout: 1, max_retries: 3 }],
      }
      await writeFile(wranglerPath, `${JSON.stringify(wranglerConfig, null, 2)}\n`)
      await run('npm', ['run', 'cf-typegen'], { cwd: app, env })
      const tsconfigPath = join(app, 'tsconfig.json')
      const tsconfig = JSON.parse(await readFile(tsconfigPath, 'utf8'))
      tsconfig.compilerOptions.types = [...tsconfig.compilerOptions.types, 'node']
      await writeFile(tsconfigPath, `${JSON.stringify(tsconfig, null, 2)}\n`)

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

      await run('npx', ['drizzle-kit', 'generate'], { cwd: app, env })
      const wrangler = join(app, 'node_modules', '.bin', 'wrangler')
      await run(wrangler, ['d1', 'migrations', 'apply', 'DB', '--local'], { cwd: app, env })

      const port = await freePort()
      const dev = startServer(
        wrangler,
        [
          'dev',
          '--test-scheduled',
          '--ip',
          '127.0.0.1',
          '--port',
          String(port),
          '--inspector-port',
          String(await freePort()),
        ],
        app,
        env,
        40_000,
      )
      server = dev
      const base = `http://127.0.0.1:${port}`
      await waitForHealth(base, dev)
      await exerciseFullStack(base)
      await exerciseV05({
        base,
        server: dev,
        receiver,
        upstream,
        tick: async () => {
          const tick = await fetch(
            `${base}/cdn-cgi/handler/scheduled?cron=${encodeURIComponent('*/5 * * * *')}`,
          )
          expect(tick.status, dev.output()).toBe(200)
        },
        flush: async () => {},
      })
    })
  },
)

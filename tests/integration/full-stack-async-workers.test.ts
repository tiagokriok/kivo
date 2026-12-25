import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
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

const failed = (error: { stdout?: string; stderr?: string }) =>
  new Error(`${error.stdout}${error.stderr}`)

const listenerFile = `import type { UserCreatedPayload } from '../events/user-created.event'

export async function handleUserCreated(payload: UserCreatedPayload): Promise<void> {
  const state = globalThis as { events?: string[] }
  state.events = [...(state.events ?? []), payload.id]
}
`

const jobFile = `import { sql } from 'drizzle-orm'
import { z } from 'zod'
import { createMailer } from '../shared/adapters/resend-mail.adapter'
import { createDb } from '../shared/db/client'
import type { JobContext, JobDefinition } from '../shared/ports/queue.port'

export const sendWelcomeSchema = z.object({
  id: z.string(),
})

export type SendWelcomePayload = z.infer<typeof sendWelcomeSchema>

export const sendWelcomeJob = {
  schema: sendWelcomeSchema,
  async handler(payload: SendWelcomePayload, ctx: JobContext): Promise<void> {
    const state = globalThis as { mailed?: string[] }
    const rows = await createDb(ctx.env).all<{ id: string }>(sql\`select \${payload.id} as id\`)
    const mailer = createMailer(ctx.env, {
      fetch: async (_url, init) => {
        const { text } = JSON.parse(String(init?.body)) as { text: string }
        state.mailed = [...(state.mailed ?? []), text]
        return new Response(JSON.stringify({ id: 'm1' }))
      },
    })
    await mailer.send({ to: 'user@example.com', subject: 'Welcome', text: \`welcome \${rows[0]?.id}\` })
  },
} satisfies JobDefinition<typeof sendWelcomeSchema>
`

const scheduleFile = `import { getCache } from '../shared/cache/client'

export async function runTick(env: object): Promise<void> {
  await getCache(env).set('ticked', true)
}
`

const routes = `.post('/users', async (c) => {
    const body = (await c.req.json()) as { id: string }
    try {
      await getEventBus(c.env).publish('user-created', body)
    } catch {
      return c.json({ error: 'invalid' }, 422)
    }
    await getQueue(c.env).enqueue('send-welcome', { id: body.id })
    await getCache(c.env).set(\`user:\${body.id}\`, true)
    await getStorage(c.env).put(
      \`users/\${body.id}.txt\`,
      new TextEncoder().encode(body.id).buffer as ArrayBuffer,
    )
    return c.json({ ok: true }, 202)
  })
  .get('/state/:id', async (c) => {
    const id = c.req.param('id')
    const state = globalThis as { events?: string[]; mailed?: string[] }
    const stored = await getStorage(c.env).get(\`users/\${id}.txt\`)
    return c.json({
      events: state.events ?? [],
      mailed: state.mailed ?? [],
      cached: (await getCache(c.env).get(\`user:\${id}\`)) ?? null,
      stored: stored ? await new Response(stored.body).text() : null,
      ticked: (await getCache(c.env).get('ticked')) ?? null,
    })
  })
  .get('/health'`

const imports = `import { getStorage } from './shared/storage/client'
import { getCache } from './shared/cache/client'
import { getEventBus } from './shared/events/client'
import { getQueue } from './shared/queue/client'
`

type State = {
  events: string[]
  mailed: string[]
  cached: boolean | null
  stored: string | null
  ticked: boolean | null
}

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')(
  'v0.4 full stack on workers (integration)',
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
      root = await mkdtemp(join(tmpdir(), 'kivo-full-stack-async-workers-'))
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

    it('runs the v0.3 stack with events, cache, queue, scheduler, mail and storage together', {
      timeout: 600_000,
    }, async () => {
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

      await install([
        `better-auth@${versions.betterAuth}`,
        `drizzle-orm@${versions.drizzleOrm}`,
        `@hono/zod-openapi@${versions.honoZodOpenapi}`,
        `@hono/swagger-ui@${versions.honoSwaggerUi}`,
        `zod@${versions.zod}`,
        `croner@${versions.croner}`,
      ])
      await install([`drizzle-kit@${versions.drizzleKit}`, `miniflare@${versions.miniflare}`], true)

      await writeFile(join(app, 'src/listeners/user-created.listener.ts'), listenerFile)
      await writeFile(join(app, 'src/jobs/send-welcome.job.ts'), jobFile)
      await writeFile(join(app, 'src/schedules/tick.schedule.ts'), scheduleFile)
      const appPath = join(app, 'src/app.ts')
      const source = await readFile(appPath, 'utf8')
      const patched = `${imports}${source}`.replace(".get('/health'", routes)
      expect(patched).not.toBe(`${imports}${source}`)
      await writeFile(appPath, patched)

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
      wranglerConfig.vars = { RESEND_API_KEY: 'key', MAIL_FROM: 'noreply@example.com' }
      wranglerConfig.kv_namespaces = [{ binding: 'CACHE', id: '00000000000000000000000000000000' }]
      wranglerConfig.r2_buckets = [{ binding: 'BUCKET', bucket_name: 'my-api' }]
      wranglerConfig.queues = {
        producers: [{ binding: 'QUEUE', queue: 'jobs' }],
        consumers: [{ queue: 'jobs', max_batch_size: 1, max_batch_timeout: 1, max_retries: 3 }],
      }
      await writeFile(wranglerPath, `${JSON.stringify(wranglerConfig, null, 2)}\n`)
      await run('npm', ['run', 'cf-typegen'], { cwd: app, env })

      const injected = [
        'src/listeners/user-created.listener.ts',
        'src/jobs/send-welcome.job.ts',
        'src/schedules/tick.schedule.ts',
        'src/app.ts',
      ]
      const biome = join(app, 'node_modules', '.bin', 'biome')
      await run(biome, ['check', '--write', ...injected], { cwd: app, env })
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
      server = startServer(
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
      )
      const base = `http://127.0.0.1:${port}`
      await waitForHealth(base, server)
      await exerciseFullStack(base)

      const post = (body: unknown) =>
        fetch(`${base}/users`, {
          method: 'POST',
          body: JSON.stringify(body),
          headers: { 'content-type': 'application/json' },
        })
      const state = async (id: string) =>
        (await (await fetch(`${base}/state/${id}`)).json()) as State

      expect((await post({ id: 1 })).status).toBe(422)
      expect((await post({ id: 'u1' })).status, server.output()).toBe(202)

      const deadline = Date.now() + 30_000
      while (!(await state('u1')).mailed.includes('welcome u1') && Date.now() < deadline) {
        await setTimeout(250)
      }
      const settled = await state('u1')
      expect(settled.events, server.output()).toEqual(['u1'])
      expect(settled.mailed, server.output()).toEqual(['welcome u1'])
      expect(settled.cached).toBe(true)
      expect(settled.stored).toBe('u1')

      expect((await state('u1')).ticked).toBeNull()
      const tick = await fetch(
        `${base}/cdn-cgi/handler/scheduled?cron=${encodeURIComponent('*/5 * * * *')}`,
      )
      expect(tick.status, server.output()).toBe(200)
      expect((await state('u1')).ticked).toBe(true)
    })
  },
)

import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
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
  CI: '1',
}

const failed = (error: { stdout?: string; stderr?: string }) =>
  new Error(`${error.stdout}${error.stderr}`)

const listenerFile = `import type { UserCreatedPayload } from '../events/user-created.event'
import { getQueue } from '../shared/queue/client'

export async function handleUserCreated(payload: UserCreatedPayload): Promise<void> {
  const state = globalThis as { listened?: string[] }
  state.listened = [...(state.listened ?? []), payload.id]
  await getQueue().enqueue('send-welcome', { id: payload.id })
}
`

const jobFile = `import { z } from 'zod'
import { getStorage } from '../shared/storage/client'
import { createMailer } from '../shared/adapters/smtp-mail.adapter'
import { getCache } from '../shared/cache/client'
import type { JobContext, JobDefinition } from '../shared/ports/queue.port'
import type { SmtpTransport } from '../shared/adapters/smtp-mail.adapter'

export const sendWelcomeSchema = z.object({
  id: z.string(),
})

export type SendWelcomePayload = z.infer<typeof sendWelcomeSchema>

export const sendWelcomeJob = {
  schema: sendWelcomeSchema,
  async handler(payload: SendWelcomePayload, _ctx: JobContext): Promise<void> {
    const transport = (globalThis as { kivoTransport?: SmtpTransport }).kivoTransport
    const mailer = createMailer(process.env, { transport })
    await mailer.send({
      to: 'user@example.com',
      subject: 'Welcome',
      text: \`welcome \${payload.id}\`,
    })
    await getStorage(process.env).put(
      \`welcome/\${payload.id}.txt\`,
      new TextEncoder().encode(payload.id).buffer as ArrayBuffer,
    )
    await getCache(process.env).set(\`welcomed:\${payload.id}\`, true)
  },
} satisfies JobDefinition<typeof sendWelcomeSchema>
`

const scheduleFile = `import { getCache } from '../shared/cache/client'

export async function runTick(env: object): Promise<void> {
  await getCache(env).set('ticked', true)
}
`

const asyncTest = `import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { schedules } from './schedules.generated'
import { getCache } from './shared/cache/client'
import { getEventBus } from './shared/events/client'
import { getScheduler } from './shared/scheduler/client'
import { getStorage } from './shared/storage/client'

const settled = async (check: () => Promise<boolean>) => {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (await check()) return true
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return false
}

describe('async stack together', () => {
  it('event reaches the listener, the queue job mails, stores and caches', async () => {
    process.env.STORAGE_DIR = await mkdtemp(join(tmpdir(), 'kivo-async-'))
    process.env.SMTP_URL = 'smtp://localhost:2525'
    process.env.MAIL_FROM = 'noreply@example.com'
    const sent: { to: unknown; text?: string }[] = []
    ;(globalThis as { kivoTransport?: unknown }).kivoTransport = {
      async sendMail(message: { to: unknown; text?: string }) {
        sent.push(message)
        return { messageId: 'm1' }
      },
    }

    await getEventBus().publish('user-created', { id: 'u1' })

    expect(await settled(async () => (await getCache().get('welcomed:u1')) === true)).toBe(true)
    expect(sent.map((message) => message.text)).toEqual(['welcome u1'])
    const stored = await getStorage(process.env).get('welcome/u1.txt')
    expect(await new Response(stored?.body).text()).toBe('u1')
  })

  it('rejects an invalid event payload before any job runs', async () => {
    await expect(getEventBus().publish('user-created', { id: 1 } as unknown as { id: string })).rejects.toThrow()
    expect((globalThis as { listened?: string[] }).listened).toEqual(['u1'])
  })

  it('dispatching the schedule cron runs the task', async () => {
    const task = schedules.find((candidate) => candidate.name === 'tick')

    await getScheduler().dispatch(task?.cron ?? '', process.env)

    expect(await getCache().get('ticked')).toBe(true)
  })
})
`

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')(
  'v0.4 full stack on node (integration)',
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
      root = await mkdtemp(join(tmpdir(), 'kivo-full-stack-async-node-'))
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
        `better-sqlite3@${versions.betterSqlite3}`,
        `@hono/zod-openapi@${versions.honoZodOpenapi}`,
        `@hono/swagger-ui@${versions.honoSwaggerUi}`,
        `zod@${versions.zod}`,
        `croner@${versions.croner}`,
        `nodemailer@${versions.nodemailer}`,
      ])
      await install(
        [
          `drizzle-kit@${versions.drizzleKit}`,
          `@types/better-sqlite3@${versions.typesBetterSqlite3}`,
        ],
        true,
      )

      await writeFile(join(app, 'src/listeners/user-created.listener.ts'), listenerFile)
      await writeFile(join(app, 'src/jobs/send-welcome.job.ts'), jobFile)
      await writeFile(join(app, 'src/schedules/tick.schedule.ts'), scheduleFile)
      await writeFile(join(app, 'src/async-stack.test.ts'), asyncTest)

      const injected = [
        'src/listeners/user-created.listener.ts',
        'src/jobs/send-welcome.job.ts',
        'src/schedules/tick.schedule.ts',
        'src/async-stack.test.ts',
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

      const withDb = { ...env, DATABASE_URL: `file:${join(root as string, 'full-stack.db')}` }
      await run('npx', ['drizzle-kit', 'generate'], { cwd: app, env: withDb })
      await run('npx', ['drizzle-kit', 'migrate'], { cwd: app, env: withDb })

      const port = await freePort()
      server = startServer('npm', ['run', 'dev'], app, { ...withDb, PORT: String(port) })
      const base = `http://127.0.0.1:${port}`
      await waitForHealth(base, server)
      await exerciseFullStack(base)
    })
  },
)

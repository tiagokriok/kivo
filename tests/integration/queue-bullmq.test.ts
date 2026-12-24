import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'
import { versions } from '../../packages/cli/src/versions.js'
import { installDeps } from '../helpers/install-deps.js'
import { runCli } from '../helpers/run-cli.js'

const run = promisify(execFile)
const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379'
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        (key === 'VITEST_MAX_WORKERS' || !key.startsWith('VITEST')) && !key.startsWith('NODE_ENV'),
    ),
  ),
  CI: '1',
  REDIS_URL: redisUrl,
}

const reachable = (url: string) =>
  new Promise<boolean>((resolve) => {
    const { hostname, port } = new URL(url)
    const socket = connect({ host: hostname, port: Number(port || 6379), timeout: 1_000 })
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
    socket.once('timeout', () => {
      socket.destroy()
      resolve(false)
    })
  })

const available = await reachable(redisUrl)
if (!available && process.env.CI) {
  throw new Error(`queue bullmq (integration): Redis not reachable at ${redisUrl} in CI`)
}
if (!available) {
  console.warn(
    `queue bullmq (integration) skipped: Redis not reachable at ${redisUrl}. Start one (docker run -p 6379:6379 redis:7) or set REDIS_URL`,
  )
}

const jobFile = `import { appendFileSync, readFileSync } from 'node:fs'
import { z } from 'zod'
import type { JobContext, JobDefinition } from '../shared/ports/queue.port'

export const sendWelcomeSchema = z.object({
  id: z.string(),
})

export type SendWelcomePayload = z.infer<typeof sendWelcomeSchema>

export const sendWelcomeJob = {
  schema: sendWelcomeSchema,
  async handler(payload: SendWelcomePayload, _ctx: JobContext): Promise<void> {
    const marker = process.env.KIVO_MARKER as string
    appendFileSync(marker, \`\${payload.id}\\n\`)
    const runs = readFileSync(marker, 'utf8').split('\\n').filter((line) => line === payload.id)
    if (payload.id === 'retry' && runs.length < 2) throw new Error('first attempt fails')
  },
} satisfies JobDefinition<typeof sendWelcomeSchema>
`

const enqueueScript = `import { getQueue } from './shared/queue/client'

await getQueue().enqueue('send-welcome', { id: process.argv[2] as string })
process.exit(0)
`

const clearScript = `import { Queue } from 'bullmq'

const queue = new Queue('kivo', { connection: { url: process.env.REDIS_URL } })
await queue.obliterate({ force: true })
await queue.close()
`

const poll = async (check: () => Promise<boolean> | boolean, timeout = 20_000) => {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await check()) return true
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return false
}

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1' || !available)(
  'queue bullmq (integration)',
  () => {
    const roots: string[] = []

    afterAll(async () => {
      await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
    })

    it('enqueues from the app, consumes in the worker with retry and shuts down on SIGTERM', {
      timeout: 600_000,
    }, async () => {
      const root = await mkdtemp(join(tmpdir(), 'kivo-queue-bullmq-'))
      roots.push(root)
      const created = await runCli(
        ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', '--runtime', 'node'],
        { cwd: root },
      )
      expect(created.code).toBe(0)
      const app = join(root, 'my-api')
      await installDeps(app, { env })
      expect(
        (await runCli(['kivo', 'add', 'config', '--provider', 'zod'], { cwd: app })).code,
      ).toBe(0)
      const added = await runCli(['kivo', 'add', 'queue', '--provider', 'bullmq'], { cwd: app })
      expect(added.code, added.stderr).toBe(0)
      const rerun = await runCli(['kivo', 'add', 'queue', '--provider', 'bullmq'], { cwd: app })
      expect(rerun.code).toBe(0)
      expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)
      await run(
        'npm',
        [
          'install',
          '--no-audit',
          '--no-fund',
          `bullmq@${versions.bullmq}`,
          `ioredis@${versions.ioredis}`,
        ],
        { cwd: app, env },
      )
      const generated = await runCli(['kivo', 'g', 'job', 'send-welcome'], { cwd: app })
      expect(generated.code, generated.stderr).toBe(0)
      await writeFile(join(app, 'src/jobs/send-welcome.job.ts'), jobFile)
      await writeFile(join(app, 'src/enqueue.ts'), enqueueScript)
      await writeFile(join(app, 'src/clear.ts'), clearScript)

      await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.', '--write'], {
        cwd: app,
        env,
      })
      await run('npm', ['run', 'typecheck'], { cwd: app, env }).catch((error) => {
        throw new Error(`${error.stdout}${error.stderr}`)
      })
      const tested = await run('npm', ['test'], { cwd: app, env }).catch((error) => {
        throw new Error(`${error.stdout}${error.stderr}`)
      })
      expect(tested.stdout).not.toMatch(/\d+ failed/)

      const tsx = join(app, 'node_modules', '.bin', 'tsx')
      const marker = join(app, 'marker.txt')
      const appEnv = { ...env, KIVO_MARKER: marker }
      await run(tsx, ['src/clear.ts'], { cwd: app, env: appEnv })

      await run(tsx, ['src/enqueue.ts', 'early'], { cwd: app, env: appEnv })
      const worker = spawn(tsx, ['src/worker.ts'], { cwd: app, env: appEnv })
      let output = ''
      worker.stdout.on('data', (chunk) => {
        output += chunk
      })
      worker.stderr.on('data', (chunk) => {
        output += chunk
      })
      const exited = new Promise<number | null>((resolve) => worker.once('exit', resolve))
      try {
        await run(tsx, ['src/enqueue.ts', 'retry'], { cwd: app, env: appEnv })

        const consumed = await poll(async () => {
          if (!existsSync(marker)) return false
          const lines = (await readFile(marker, 'utf8')).split('\n')
          return lines.includes('early') && lines.filter((line) => line === 'retry').length >= 2
        })
        expect(consumed, output).toBe(true)
        expect(output).toContain('job attempt failed')
      } finally {
        worker.kill('SIGTERM')
      }
      expect(await exited).toBe(0)
      expect(output).toContain('SIGTERM received')

      await run(tsx, ['src/clear.ts'], { cwd: app, env: appEnv })
    })
  },
)

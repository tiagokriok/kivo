import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'
import { installDeps } from '../helpers/install-deps.js'
import { runCli } from '../helpers/run-cli.js'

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

const isDead = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null

const failed = (error: { stdout?: string; stderr?: string }) =>
  new Error(`${error.stdout}${error.stderr}`)

const countingJob = `import { z } from 'zod'
import type { JobContext, JobDefinition } from '../shared/ports/queue.port'

export const tickSchema = z.object({
  id: z.string(),
})

export type TickPayload = z.infer<typeof tickSchema>

export const tickJob = {
  schema: tickSchema,
  async handler(payload: TickPayload, ctx: JobContext): Promise<void> {
    if (ctx.attempt < 2) throw new Error('first attempt fails')
    const state = globalThis as { consumed?: string[] }
    state.consumed = [...(state.consumed ?? []), \`\${payload.id}:\${ctx.attempt}\`]
  },
} satisfies JobDefinition<typeof tickSchema>
`

const routes = `.post('/enqueue', async (c) => {
    try {
      await getQueue(c.env).enqueue('tick', await c.req.json())
    } catch {
      return c.json({ error: 'invalid' }, 422)
    }
    return c.json({ ok: true }, 202)
  })
  .get('/consumed', (c) => c.json({ consumed: (globalThis as { consumed?: string[] }).consumed ?? [] }))
  .get('/health'`

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')(
  'queue cloudflare-queues (integration)',
  () => {
    const roots: string[] = []

    afterAll(async () => {
      await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
    })

    it('generated app passes its checks and consumes an enqueued job under wrangler dev', {
      timeout: 600_000,
    }, async () => {
      const root = await mkdtemp(join(tmpdir(), 'kivo-queue-cloudflare-'))
      roots.push(root)
      const created = await runCli(
        ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git'],
        { cwd: root },
      )
      expect(created.code).toBe(0)
      const app = join(root, 'my-api')
      await installDeps(app, { env })

      for (const args of [
        ['add', 'config', '--provider', 'zod'],
        ['add', 'queue', '--provider', 'memory'],
        ['add', 'queue', '--provider', 'cloudflare-queues'],
        ['g', 'job', 'tick'],
      ]) {
        const result = await runCli(['kivo', ...args], { cwd: app })
        expect(result.code, result.stderr).toBe(0)
      }
      const rerun = await runCli(['kivo', 'add', 'queue', '--provider', 'cloudflare-queues'], {
        cwd: app,
      })
      expect(rerun.code).toBe(0)
      expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)

      await writeFile(join(app, 'src/jobs/tick.job.ts'), countingJob)
      const appPath = join(app, 'src/app.ts')
      const source = await readFile(appPath, 'utf8')
      const patched = `import { getQueue } from './shared/queue/client'\n${source}`.replace(
        ".get('/health'",
        routes,
      )
      expect(patched).not.toBe(source)
      await writeFile(appPath, patched)
      const wranglerPath = join(app, 'wrangler.jsonc')
      const wrangler = JSON.parse(await readFile(wranglerPath, 'utf8'))
      wrangler.queues = {
        producers: [{ binding: 'QUEUE', queue: 'jobs' }],
        consumers: [{ queue: 'jobs', max_batch_size: 1, max_batch_timeout: 1, max_retries: 3 }],
      }
      await writeFile(wranglerPath, `${JSON.stringify(wrangler, null, 2)}\n`)
      await run('npm', ['run', 'cf-typegen'], { cwd: app, env })
      await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '--write', '.'], {
        cwd: app,
        env,
      }).catch((error) => {
        throw failed(error)
      })
      await run('npm', ['run', 'typecheck'], { cwd: app, env }).catch((error) => {
        throw failed(error)
      })
      const tested = await run('npm', ['test'], { cwd: app, env }).catch((error) => {
        throw failed(error)
      })
      expect(tested.stdout).not.toMatch(/\d+ failed/)

      const port = await freePort()
      const child = spawn(
        join(app, 'node_modules', '.bin', 'wrangler'),
        [
          'dev',
          '--ip',
          '127.0.0.1',
          '--port',
          String(port),
          '--inspector-port',
          String(await freePort()),
        ],
        { cwd: app, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
      )
      let output = ''
      const collect = (chunk: Buffer) => {
        output = `${output}${chunk}`.slice(-4000)
      }
      child.stdout?.on('data', collect)
      child.stderr?.on('data', collect)
      const base = `http://127.0.0.1:${port}`
      try {
        const deadline = Date.now() + 60_000
        for (;;) {
          if (isDead(child)) throw new Error(`wrangler dev exited\n${output}`)
          if (Date.now() > deadline) throw new Error(`timed out waiting for wrangler\n${output}`)
          try {
            const ready = await fetch(`${base}/health`, { signal: AbortSignal.timeout(5000) })
            if (ready.status === 200) break
          } catch {}
          await setTimeout(500)
        }
        const post = (body: unknown) =>
          fetch(`${base}/enqueue`, {
            method: 'POST',
            body: JSON.stringify(body),
            headers: { 'content-type': 'application/json' },
          })
        const consumed = async () =>
          ((await (await fetch(`${base}/consumed`)).json()) as { consumed: string[] }).consumed

        expect((await post({ id: 1 })).status).toBe(422)
        expect((await post({ id: 'job_1' })).status, output).toBe(202)

        const until = Date.now() + 30_000
        while ((await consumed()).length === 0 && Date.now() < until) await setTimeout(250)
        expect(await consumed(), output).toEqual(['job_1:2'])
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

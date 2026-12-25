import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'
import { versions } from '../../packages/cli/src/versions.js'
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

const countingTask = (
  name: string,
) => `export async function run${name}(_env: object): Promise<void> {
  const counter = globalThis as { ran?: number }
  counter.ran = (counter.ran ?? 0) + 1
}
`

const nodeTest = `import { describe, expect, it } from 'vitest'
import { schedules } from './schedules.generated'
import { getScheduler, startScheduler } from './shared/scheduler/client'

const counter = globalThis as { ran?: number }

describe('scheduler on node', () => {
  it('runs the task when its cron is dispatched', async () => {
    counter.ran = 0
    const task = schedules.find((candidate) => candidate.name === 'tick')

    await getScheduler().dispatch(task?.cron ?? '', {})

    expect(counter.ran).toBe(1)
  })

  it('starts the registered crons on boot and stops them', async () => {
    counter.ran = 0
    const stop = startScheduler({})
    const deadline = Date.now() + 5000
    while ((counter.ran ?? 0) === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    stop()
    const afterStop = counter.ran ?? 0
    await new Promise((resolve) => setTimeout(resolve, 1500))

    expect(afterStop).toBeGreaterThan(0)
    expect(counter.ran).toBe(afterStop)
  })
})
`

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')('scheduler native (integration)', () => {
  const roots: string[] = []

  afterAll(async () => {
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
  })

  async function makeApp(flags: string[], cron: string) {
    const root = await mkdtemp(join(tmpdir(), 'kivo-scheduler-native-'))
    roots.push(root)
    const created = await runCli(
      ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', ...flags],
      { cwd: root },
    )
    expect(created.code).toBe(0)
    const app = join(root, 'my-api')
    await installDeps(app, { env })
    await run('npm', ['install', '--no-audit', '--no-fund', `croner@${versions.croner}`], {
      cwd: app,
      env,
    })
    for (const args of [
      ['add', 'scheduler', '--provider', 'native'],
      ['g', 'schedule', 'tick', '--cron', cron],
    ]) {
      const result = await runCli(['kivo', ...args], { cwd: app })
      expect(result.code, result.stderr).toBe(0)
    }
    const rerun = await runCli(['kivo', 'g', 'schedule', 'tick', '--cron', cron], { cwd: app })
    expect(rerun.code).toBe(0)
    expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)
    await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], { cwd: app, env }).catch(
      (error) => {
        throw failed(error)
      },
    )
    await run('npm', ['run', 'typecheck'], { cwd: app, env }).catch((error) => {
      throw failed(error)
    })
    const generated = await run('npm', ['test'], { cwd: app, env }).catch((error) => {
      throw failed(error)
    })
    expect(generated.stdout).not.toMatch(/\d+ failed/)
    return app
  }

  it('node: generated tests pass and tasks start on boot', { timeout: 600_000 }, async () => {
    const app = await makeApp(['--runtime', 'node'], '* * * * * *')
    await writeFile(join(app, 'src/schedules/tick.schedule.ts'), countingTask('Tick'))
    await writeFile(join(app, 'src/scheduler-node.test.ts'), nodeTest)

    const tested = await run('npm', ['test', '--', 'src/scheduler-node.test.ts'], {
      cwd: app,
      env,
    }).catch((error) => {
      throw failed(error)
    })

    expect(tested.stdout).not.toMatch(/\d+ failed/)
  })

  it('node: the wired src/index.ts starts the scheduler at boot', {
    timeout: 600_000,
  }, async () => {
    const app = await makeApp(['--runtime', 'node'], '* * * * * *')
    await writeFile(
      join(app, 'src/schedules/tick.schedule.ts'),
      "export async function runTick(_env: object): Promise<void> {\n  console.log('tick-ran')\n}\n",
    )
    const child = spawn(join(app, 'node_modules', '.bin', 'tsx'), ['src/index.ts'], {
      cwd: app,
      env: { ...env, PORT: String(await freePort()) },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    const collect = (chunk: Buffer) => {
      output = `${output}${chunk}`.slice(-4000)
    }
    child.stdout?.on('data', collect)
    child.stderr?.on('data', collect)
    try {
      const deadline = Date.now() + 30_000
      while (!output.includes('tick-ran') && Date.now() < deadline && !isDead(child)) {
        await setTimeout(250)
      }
      expect(output).toContain('tick-ran')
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

  it('workers: dispatches the scheduled handler by cron under wrangler dev', {
    timeout: 600_000,
  }, async () => {
    const cron = '*/5 * * * *'
    const app = await makeApp([], cron)
    await writeFile(join(app, 'src/schedules/tick.schedule.ts'), countingTask('Tick'))
    const appPath = join(app, 'src/app.ts')
    const source = await readFile(appPath, 'utf8')
    const patched = source.replace(
      ".get('/health'",
      ".get('/ran', (c) => c.json({ ran: (globalThis as { ran?: number }).ran ?? 0 }))\n  .get('/health'",
    )
    expect(patched).not.toBe(source)
    await writeFile(appPath, patched)
    const port = await freePort()
    const inspectorPort = await freePort()
    const child = spawn(
      join(app, 'node_modules', '.bin', 'wrangler'),
      [
        'dev',
        '--test-scheduled',
        '--ip',
        '127.0.0.1',
        '--port',
        String(port),
        '--inspector-port',
        String(inspectorPort),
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
      const ran = async () => ((await (await fetch(`${base}/ran`)).json()) as { ran: number }).ran

      const other = await fetch(
        `${base}/cdn-cgi/handler/scheduled?cron=${encodeURIComponent('0 0 1 1 *')}`,
      )
      expect(other.status).toBe(200)
      expect(await ran()).toBe(0)

      const hit = await fetch(`${base}/cdn-cgi/handler/scheduled?cron=${encodeURIComponent(cron)}`)
      expect(hit.status, output).toBe(200)
      expect(await ran()).toBe(1)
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
})

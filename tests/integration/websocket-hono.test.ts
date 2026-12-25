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

type Frame = Record<string, unknown>

async function connect(url: string) {
  const socket = new WebSocket(url)
  const frames: Frame[] = []
  socket.addEventListener('message', (event) => {
    frames.push(JSON.parse(String(event.data)))
  })
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true })
    socket.addEventListener('error', () => reject(new Error(`cannot connect to ${url}`)), {
      once: true,
    })
  })
  const waitFor = async (match: (frame: Frame) => boolean) => {
    const deadline = Date.now() + 10_000
    for (;;) {
      const found = frames.find(match)
      if (found) return found
      if (Date.now() > deadline) throw new Error(`no matching frame in ${JSON.stringify(frames)}`)
      await setTimeout(25)
    }
  }
  return {
    frames,
    waitFor,
    send: (frame: unknown) =>
      socket.send(typeof frame === 'string' ? frame : JSON.stringify(frame)),
    isOpen: () => socket.readyState === WebSocket.OPEN,
    close: () => socket.close(),
  }
}

const notifyRoute = `
  .post('/notify', (c) =>
    c.json({
      delivered: getBroadcaster(c.env, 'chat').publish('lobby', {
        type: 'message',
        room: 'lobby',
        data: 'from-http',
      }),
    }),
  )
  .get('/health'`

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')('websocket hono (integration)', () => {
  const roots: string[] = []

  afterAll(async () => {
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
  })

  async function makeApp(flags: string[]) {
    const root = await mkdtemp(join(tmpdir(), 'kivo-websocket-'))
    roots.push(root)
    const created = await runCli(
      ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', ...flags],
      { cwd: root },
    )
    expect(created.code).toBe(0)
    const app = join(root, 'my-api')
    await installDeps(app, { env })
    for (const args of [
      ['add', 'cors', '--provider', 'hono'],
      ['add', 'logger', '--provider', 'console'],
      ['add', 'websocket', '--provider', 'hono'],
      ['g', 'websocket', 'chat'],
    ]) {
      const result = await runCli(['kivo', ...args], { cwd: app })
      expect(result.code, result.stderr).toBe(0)
    }
    const rerun = await runCli(['kivo', 'g', 'websocket', 'chat'], { cwd: app })
    expect(rerun.code).toBe(0)
    expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)
    const packages = [`zod@${versions.zod}`, ...(flags.length > 0 ? [`ws@${versions.ws}`] : [])]
    await run('npm', ['install', '--no-audit', '--no-fund', ...packages], { cwd: app, env })
    if (flags.length > 0) {
      await run(
        'npm',
        ['install', '--no-audit', '--no-fund', '-D', `@types/ws@${versions.typesWs}`],
        {
          cwd: app,
          env,
        },
      )
    }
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
    const appPath = join(app, 'src/app.ts')
    const source = await readFile(appPath, 'utf8')
    const patched = `import { getBroadcaster } from './shared/websocket/client'\n${source}`.replace(
      "\n  .get('/health'",
      notifyRoute,
    )
    expect(patched).toContain('/notify')
    await writeFile(appPath, patched)
    return app
  }

  async function withServer(
    app: string,
    flags: string[],
    body: (base: string, output: () => string) => Promise<void>,
  ) {
    const port = await freePort()
    const node = flags.length > 0
    const child = node
      ? spawn(join(app, 'node_modules', '.bin', 'tsx'), ['src/index.ts'], {
          cwd: app,
          env: { ...env, PORT: String(port) },
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      : spawn(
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
    const base = `127.0.0.1:${port}`
    try {
      const deadline = Date.now() + 60_000
      for (;;) {
        if (isDead(child)) throw new Error(`server exited\n${output}`)
        if (Date.now() > deadline) throw new Error(`timed out waiting for the server\n${output}`)
        try {
          const ready = await fetch(`http://${base}/health`, { signal: AbortSignal.timeout(5000) })
          if (ready.status === 200) break
        } catch {}
        await setTimeout(500)
      }
      await body(base, () => output).catch((error) => {
        throw new Error(`${error}\n${output}`)
      })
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

  const flow = async (base: string, output: () => string, shared: boolean) => {
    const [alice, bob, carol] = await Promise.all([
      connect(`ws://${base}/ws/chat`),
      connect(`ws://${base}/ws/chat`),
      connect(`ws://${base}/ws/chat`),
    ])
    alice.send({ type: 'join', room: 'lobby' })
    bob.send({ type: 'join', room: 'lobby' })
    carol.send({ type: 'join', room: 'elsewhere' })
    await alice.waitFor((frame) => frame.type === 'joined')
    await bob.waitFor((frame) => frame.type === 'joined')
    await carol.waitFor((frame) => frame.type === 'joined')

    alice.send({ type: 'publish', room: 'lobby', data: 'hello' })

    const expected = { type: 'message', room: 'lobby', data: 'hello' }
    expect(await alice.waitFor((frame) => frame.type === 'message')).toEqual(expected)
    if (shared) expect(await bob.waitFor((frame) => frame.type === 'message')).toEqual(expected)

    bob.send('not json')
    bob.send({ type: 'teleport' })
    expect((await bob.waitFor((frame) => frame.code === 'invalid_json')).type).toBe('error')
    expect((await bob.waitFor((frame) => frame.code === 'invalid_message')).type).toBe('error')
    expect(bob.isOpen()).toBe(true)
    bob.send({ type: 'leave', room: 'lobby' })
    await bob.waitFor((frame) => frame.type === 'left')

    if (shared) {
      const notified = await fetch(`http://${base}/notify`, { method: 'POST' })
      expect(await notified.json(), output()).toEqual({ delivered: 1 })
      await alice.waitFor((frame) => frame.data === 'from-http')
      alice.close()
      await setTimeout(200)
      const afterClose = await fetch(`http://${base}/notify`, { method: 'POST' })
      expect(await afterClose.json()).toEqual({ delivered: 0 })
    }
    expect(bob.frames.some((frame) => frame.data === 'hello' && !shared)).toBe(false)
    expect(carol.frames.some((frame) => frame.type === 'message')).toBe(false)
    alice.close()
    bob.close()
    carol.close()
  }

  it('node: two real clients share a room', { timeout: 600_000 }, async () => {
    const flags = ['--runtime', 'node']
    const app = await makeApp(flags)

    await withServer(app, flags, (base, output) => flow(base, output, true))
  })

  it('workers: the 101 upgrade survives cors and logger, typed errors, acks and the publisher echo work under wrangler dev', {
    timeout: 600_000,
  }, async () => {
    const app = await makeApp([])

    await withServer(app, [], (base, output) => flow(base, output, false))
  })
})

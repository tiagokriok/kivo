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
  .post('/notify', async (c) =>
    c.json({
      delivered: await getBroadcaster(c.env, 'chat').publish('lobby', {
        type: 'message',
        room: 'lobby',
        data: 'from-http',
      }),
    }),
  )
  .get('/count/:room', async (c) =>
    c.json({ count: await getBroadcaster(c.env, 'chat').count(c.req.param('room')) }),
  )
  .get('/health'`

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')(
  'websocket durable-objects (integration)',
  () => {
    const roots: string[] = []

    afterAll(async () => {
      await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
    })

    async function makeApp() {
      const root = await mkdtemp(join(tmpdir(), 'kivo-websocket-do-'))
      roots.push(root)
      const created = await runCli(
        ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git'],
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
        ['add', 'websocket', '--provider', 'durable-objects'],
      ]) {
        const result = await runCli(['kivo', ...args], { cwd: app })
        expect(result.code, result.stderr).toBe(0)
      }
      const rerun = await runCli(['kivo', 'add', 'websocket', '--provider', 'durable-objects'], {
        cwd: app,
      })
      expect(rerun.code).toBe(0)
      expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)

      const wranglerPath = join(app, 'wrangler.jsonc')
      const wrangler = JSON.parse(await readFile(wranglerPath, 'utf8'))
      wrangler.durable_objects = {
        bindings: [{ name: 'WEBSOCKET_ROOMS', class_name: 'WebSocketRooms' }],
      }
      wrangler.migrations = [{ tag: 'v1', new_sqlite_classes: ['WebSocketRooms'] }]
      await writeFile(wranglerPath, `${JSON.stringify(wrangler, null, 2)}\n`)
      await run('npm', ['run', 'cf-typegen'], { cwd: app, env })
      await run('npm', ['install', '--no-audit', '--no-fund', `zod@${versions.zod}`], {
        cwd: app,
        env,
      })
      const appPath = join(app, 'src/app.ts')
      const source = await readFile(appPath, 'utf8')
      const patched =
        `import { getBroadcaster } from './shared/websocket/client'\n${source}`.replace(
          "\n  .get('/health'",
          notifyRoute,
        )
      expect(patched).toContain('/notify')
      await writeFile(appPath, patched)
      await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '--write', '.'], {
        cwd: app,
        env,
      }).catch((error) => {
        throw failed(error)
      })
      await run('npm', ['run', 'typecheck'], { cwd: app, env }).catch((error) => {
        throw failed(error)
      })
      const generated = await run('npm', ['test'], { cwd: app, env }).catch((error) => {
        throw failed(error)
      })
      expect(generated.stdout).not.toMatch(/\d+ failed/)
      return app
    }

    it('workers: broadcast reaches clients on different connections and rooms survive hibernation', {
      timeout: 600_000,
    }, async () => {
      const app = await makeApp()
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
      const base = `127.0.0.1:${port}`
      const json = async (response: Response) => {
        const text = await response.text()
        if (!response.ok) {
          await setTimeout(300)
          throw new Error(`${response.status} ${text}\n${output.slice(-2500)}`)
        }
        return JSON.parse(text)
      }
      try {
        const deadline = Date.now() + 60_000
        for (;;) {
          if (isDead(child)) throw new Error(`wrangler dev exited\n${output}`)
          if (Date.now() > deadline) throw new Error(`timed out waiting for wrangler\n${output}`)
          try {
            const ready = await fetch(`http://${base}/health`, {
              signal: AbortSignal.timeout(5000),
            })
            if (ready.status === 200) break
          } catch {}
          await setTimeout(500)
        }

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
        expect(await bob.waitFor((frame) => frame.type === 'message')).toEqual(expected)

        bob.send('not json')
        bob.send({ type: 'teleport' })
        expect((await bob.waitFor((frame) => frame.code === 'invalid_json')).type).toBe('error')
        expect((await bob.waitFor((frame) => frame.code === 'invalid_message')).type).toBe('error')
        expect(bob.isOpen()).toBe(true)

        const counted = await fetch(`http://${base}/count/lobby`)
        const countedText = await counted.text()
        await setTimeout(500)
        expect(
          JSON.parse(countedText.startsWith('{') ? countedText : '{}'),
          `${countedText}\n${output.slice(-1500)}`,
        ).toEqual({ count: 2 })
        const notified = await fetch(`http://${base}/notify`, { method: 'POST' })
        expect(await json(notified), output).toEqual({ delivered: 2 })
        await alice.waitFor((frame) => frame.data === 'from-http')
        await bob.waitFor((frame) => frame.data === 'from-http')

        bob.send({ type: 'leave', room: 'lobby' })
        await bob.waitFor((frame) => frame.type === 'left')
        const afterLeave = await fetch(`http://${base}/notify`, { method: 'POST' })
        expect(await json(afterLeave)).toEqual({ delivered: 1 })

        await setTimeout(12_000)
        alice.send({ type: 'publish', room: 'lobby', data: 'after-sleep' })
        await alice.waitFor((frame) => frame.data === 'after-sleep')
        expect(await json(await fetch(`http://${base}/count/lobby`))).toEqual({ count: 1 })

        alice.close()
        await setTimeout(500)
        const afterClose = await fetch(`http://${base}/notify`, { method: 'POST' })
        expect(await json(afterClose)).toEqual({ delivered: 0 })
        expect(carol.frames.some((frame) => frame.type === 'message')).toBe(false)

        const plain = await fetch(`http://${base}/ws/chat`)
        expect(plain.status).toBe(426)
        bob.close()
        carol.close()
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

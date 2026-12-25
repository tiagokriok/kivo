import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'
import { capabilities } from '../../packages/cli/src/capabilities.js'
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
    const server = createNetServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number }
      server.close(() => resolve(port))
    })
  })

const isDead = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null

const failed = (error: { stdout?: string; stderr?: string }) =>
  new Error(`${error.stdout}${error.stderr}`)

type OtlpSpan = { name: string; traceId: string; spanId: string }

async function startReceiver() {
  const bodies: string[] = []
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      bodies.push(Buffer.concat(chunks).toString('utf8'))
      response.setHeader('content-type', 'application/json')
      response.end('{}')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  const spans = (): OtlpSpan[] =>
    bodies.flatMap((body) =>
      JSON.parse(body).resourceSpans.flatMap((resource: { scopeSpans: { spans: OtlpSpan[] }[] }) =>
        resource.scopeSpans.flatMap((scope) => scope.spans),
      ),
    )
  const waitForSpan = async (name: string, timeoutMs = 30_000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const found = spans().find((span) => span.name === name)
      if (found) return found
      await setTimeout(100)
    }
    throw new Error(`missing span ${name}, got ${JSON.stringify(spans().map((s) => s.name))}`)
  }
  return {
    endpoint: `http://127.0.0.1:${port}`,
    waitForSpan,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

type Receiver = Awaited<ReturnType<typeof startReceiver>>

type LogLine = { message?: string; path?: string; trace_id?: string; span_id?: string }

const requestLines = (output: string): LogLine[] =>
  output
    .split('\n')
    .flatMap((line) => {
      const start = line.indexOf('{')
      if (start === -1) return []
      try {
        return [JSON.parse(line.slice(start)) as LogLine]
      } catch {
        return []
      }
    })
    .filter((line) => line.message === 'request')

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')(
  'telemetry logger correlation (integration)',
  () => {
    const roots: string[] = []
    const receivers: Receiver[] = []

    afterAll(async () => {
      await Promise.all(receivers.map((receiver) => receiver.close()))
      await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
    })

    async function makeApp(flags: string[], provider: string) {
      const root = await mkdtemp(join(tmpdir(), 'kivo-telemetry-logger-'))
      roots.push(root)
      const created = await runCli(
        ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', ...flags],
        { cwd: root },
      )
      expect(created.code).toBe(0)
      const app = join(root, 'my-api')
      const installs: [string, string][] = [
        ['config', 'zod'],
        ['logger', provider],
        ['telemetry', 'otel'],
      ]
      for (const [name, p] of installs) {
        const result = await runCli(['kivo', 'add', name, '--provider', p], { cwd: app })
        expect(result.code, result.stderr).toBe(0)
      }
      const dependencies = installs.flatMap(
        ([name, p]) => capabilities[name]?.providers[p]?.dependencies ?? [],
      )
      await installDeps(app, { env })
      await run('npm', ['install', '--no-audit', '--no-fund', ...dependencies], {
        cwd: app,
        env,
      }).catch((error) => {
        throw failed(error)
      })
      return app
    }

    async function check(app: string) {
      const biome = join(app, 'node_modules', '.bin', 'biome')
      await run(biome, ['check', '--write', 'src'], { cwd: app, env }).catch((error) => {
        throw failed(error)
      })
      await run('npm', ['run', 'typecheck'], { cwd: app, env }).catch((error) => {
        throw failed(error)
      })
      const generated = await run('npm', ['test'], { cwd: app, env }).catch((error) => {
        throw failed(error)
      })
      expect(generated.stdout).not.toMatch(/\d+ failed/)
    }

    const spawnGroup = (
      command: string,
      args: string[],
      cwd: string,
      extraEnv: Record<string, string>,
    ) => {
      const child = spawn(command, args, {
        cwd,
        env: { ...env, ...extraEnv },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const state = { output: '' }
      const collect = (chunk: Buffer) => {
        state.output = `${state.output}${chunk}`.slice(-20_000)
      }
      child.stdout?.on('data', collect)
      child.stderr?.on('data', collect)
      return { child, state }
    }

    async function stopGroup(child: ChildProcess, signal: NodeJS.Signals) {
      if (isDead(child)) return
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
      try {
        if (child.pid) process.kill(-child.pid, signal)
      } catch {}
      await exited
    }

    async function waitForHealth(base: string, child: ChildProcess, state: { output: string }) {
      const deadline = Date.now() + 60_000
      for (;;) {
        if (isDead(child)) throw new Error(`process exited\n${state.output}`)
        if (Date.now() > deadline) throw new Error(`timed out waiting for server\n${state.output}`)
        try {
          const ready = await fetch(`${base}/health`, { signal: AbortSignal.timeout(5000) })
          if (ready.status === 200) return
        } catch {}
        await setTimeout(500)
      }
    }

    async function waitForRequestLine(state: { output: string }, path: string) {
      const deadline = Date.now() + 15_000
      while (Date.now() < deadline) {
        const found = requestLines(state.output).find((line) => line.path === path)
        if (found) return found
        await setTimeout(100)
      }
      throw new Error(`no request log line for ${path}\n${state.output}`)
    }

    it.each(['console', 'pino'])(
      'node %s: log lines carry the exported trace id, and none without a span',
      { timeout: 600_000 },
      async (provider) => {
        const app = await makeApp(['--runtime', 'node'], provider)
        await check(app)
        const tsx = join(app, 'node_modules', '.bin', 'tsx')

        const receiver = await startReceiver()
        receivers.push(receiver)
        const tracedPort = await freePort()
        const traced = spawnGroup(tsx, ['src/index.ts'], app, {
          PORT: String(tracedPort),
          OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint,
          OTEL_SERVICE_NAME: 'integration-api',
        })
        try {
          const base = `http://127.0.0.1:${tracedPort}`
          await waitForHealth(base, traced.child, traced.state)
          expect((await fetch(`${base}/health`)).status).toBe(200)
          await stopGroup(traced.child, 'SIGTERM')

          const span = await receiver.waitForSpan('GET /health')
          const line = await waitForRequestLine(traced.state, '/health')
          expect(line.trace_id).toBe(span.traceId)
          expect(line.span_id).toBe(span.spanId)
        } finally {
          await stopGroup(traced.child, 'SIGKILL')
        }

        const plainPort = await freePort()
        const plain = spawnGroup(tsx, ['src/index.ts'], app, { PORT: String(plainPort) })
        try {
          const base = `http://127.0.0.1:${plainPort}`
          await waitForHealth(base, plain.child, plain.state)
          const line = await waitForRequestLine(plain.state, '/health')
          expect(line).not.toHaveProperty('trace_id')
          expect(line).not.toHaveProperty('span_id')
        } finally {
          await stopGroup(plain.child, 'SIGKILL')
        }
      },
    )

    it('workers console: log lines carry the exported trace id under wrangler dev', {
      timeout: 600_000,
    }, async () => {
      const app = await makeApp([], 'console')
      const receiver = await startReceiver()
      receivers.push(receiver)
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
      wranglerConfig.compatibility_flags = ['nodejs_als']
      await writeFile(wranglerPath, `${JSON.stringify(wranglerConfig, null, 2)}\n`)
      await run('npm', ['run', 'cf-typegen'], { cwd: app, env })
      await check(app)

      const port = await freePort()
      const server = spawnGroup(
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
        app,
        {},
      )
      try {
        const base = `http://127.0.0.1:${port}`
        await waitForHealth(base, server.child, server.state)
        expect((await fetch(`${base}/health`)).status).toBe(200)

        const span = await receiver.waitForSpan('GET /health', 60_000)
        const line = await waitForRequestLine(server.state, '/health')
        expect(line.trace_id).toBe(span.traceId)
        expect(line.span_id).toBe(span.spanId)
      } finally {
        await stopGroup(server.child, 'SIGKILL')
      }
    })
  },
)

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

const HEADER_SECRET = 'otel-header-secret'
const QUERY_SECRET = 'query-string-secret'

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

type OtlpSpan = {
  name: string
  kind: number
  attributes: { key: string; value: Record<string, unknown> }[]
}

type Received = {
  path: string
  headers: Record<string, string | string[] | undefined>
  body: string
}

async function startReceiver() {
  const received: Received[] = []
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      received.push({
        path: request.url ?? '',
        headers: request.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      })
      response.setHeader('content-type', 'application/json')
      response.end('{}')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  const spans = (): OtlpSpan[] =>
    received.flatMap((entry) =>
      JSON.parse(entry.body).resourceSpans.flatMap(
        (resource: { scopeSpans: { spans: OtlpSpan[] }[] }) =>
          resource.scopeSpans.flatMap((scope) => scope.spans),
      ),
    )
  const waitForSpan = async (name: string, timeoutMs = 20_000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const found = spans().find((span) => span.name === name)
      if (found) return found
      await setTimeout(100)
    }
    throw new Error(`no span named ${name}, got ${JSON.stringify(spans().map((s) => s.name))}`)
  }
  return {
    port,
    endpoint: `http://127.0.0.1:${port}`,
    received,
    spans,
    waitForSpan,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

const attribute = (span: OtlpSpan, key: string) =>
  Object.values(span.attributes.find((entry) => entry.key === key)?.value ?? {})[0]

async function killGroup(child: ChildProcess) {
  if (isDead(child)) return
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  try {
    if (child.pid) process.kill(-child.pid, 'SIGKILL')
  } catch {}
  await exited
}

function collectOutput(child: ChildProcess) {
  const state = { output: '' }
  const collect = (chunk: Buffer) => {
    state.output = `${state.output}${chunk}`.slice(-4000)
  }
  child.stdout?.on('data', collect)
  child.stderr?.on('data', collect)
  return state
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

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')('telemetry otel (integration)', () => {
  const roots: string[] = []
  const receivers: { close: () => Promise<void> }[] = []

  afterAll(async () => {
    await Promise.all(receivers.map((receiver) => receiver.close()))
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
  })

  async function makeApp(flags: string[], extra: [string, string][] = []) {
    const root = await mkdtemp(join(tmpdir(), 'kivo-telemetry-otel-'))
    roots.push(root)
    const created = await runCli(
      ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', ...flags],
      { cwd: root },
    )
    expect(created.code).toBe(0)
    const app = join(root, 'my-api')
    const installs: [string, string][] = [['config', 'zod'], ...extra, ['telemetry', 'otel']]
    for (const [name, provider] of installs) {
      const result = await runCli(['kivo', 'add', name, '--provider', provider], { cwd: app })
      expect(result.code, result.stderr).toBe(0)
    }
    const dependencies = installs.flatMap(
      ([name, provider]) => capabilities[name]?.providers[provider]?.dependencies ?? [],
    )
    await installDeps(app, { env })
    await run('npm', ['install', '--no-audit', '--no-fund', ...dependencies], {
      cwd: app,
      env,
    }).catch((error) => {
      throw failed(error)
    })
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

  async function newReceiver() {
    const receiver = await startReceiver()
    receivers.push(receiver)
    return receiver
  }

  const assertExported = async (
    receiver: Awaited<ReturnType<typeof startReceiver>>,
    timeoutMs?: number,
  ) => {
    const span = await receiver.waitForSpan('GET /health', timeoutMs)
    expect(span.kind).toBe(2)
    expect(attribute(span, 'http.route')).toBe('/health')
    expect(attribute(span, 'http.request.method')).toBe('GET')
    expect(attribute(span, 'http.response.status_code')).toBe(200)
    const first = receiver.received[0]
    expect(first?.path).toBe('/v1/traces')
    expect(first?.headers['x-api-key']).toBe(HEADER_SECRET)
    const payload = receiver.received.map((entry) => entry.body).join('')
    expect(payload).not.toContain(HEADER_SECRET)
    expect(payload).not.toContain(QUERY_SECRET)
    expect(payload).toContain('integration-api')
  }

  it('node: exports request spans and flushes pending spans on SIGTERM', {
    timeout: 600_000,
  }, async () => {
    const app = await makeApp(['--runtime', 'node'])
    const receiver = await newReceiver()
    const port = await freePort()
    const child = spawn(join(app, 'node_modules', '.bin', 'tsx'), ['src/index.ts'], {
      cwd: app,
      env: {
        ...env,
        PORT: String(port),
        OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint,
        OTEL_EXPORTER_OTLP_HEADERS: `x-api-key=${HEADER_SECRET}`,
        OTEL_SERVICE_NAME: 'integration-api',
      },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const state = collectOutput(child)
    try {
      const base = `http://127.0.0.1:${port}`
      await waitForHealth(base, child, state)
      receiver.received.length = 0
      const response = await fetch(`${base}/health?token=${QUERY_SECRET}`, {
        headers: { authorization: 'Bearer caller-secret' },
      })
      expect(response.status).toBe(200)
      await setTimeout(500)
      expect(receiver.received).toHaveLength(0)

      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
      if (child.pid) process.kill(-child.pid, 'SIGTERM')
      await exited

      await assertExported(receiver)
      expect(receiver.received.map((entry) => entry.body).join('')).not.toContain('caller-secret')
    } finally {
      await killGroup(child)
    }
  })

  it('node: a production boot without an endpoint fails before listening', {
    timeout: 600_000,
  }, async () => {
    const app = await makeApp(['--runtime', 'node'])
    const port = await freePort()
    const child = spawn(join(app, 'node_modules', '.bin', 'tsx'), ['src/index.ts'], {
      cwd: app,
      env: { ...env, PORT: String(port), APP_ENV: 'production' },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const state = collectOutput(child)
    try {
      const exitCode = await new Promise<number | null>((resolve) =>
        child.once('exit', (code) => resolve(code)),
      )

      expect(exitCode).not.toBe(0)
      expect(state.output).toContain('OTEL_EXPORTER_OTLP_ENDPOINT')
    } finally {
      await killGroup(child)
    }
  })

  it('workers: exports through waitUntil under wrangler dev and bundles without node builtins', {
    timeout: 600_000,
  }, async () => {
    const app = await makeApp([])
    const receiver = await newReceiver()
    await writeFile(
      join(app, '.dev.vars'),
      [
        `OTEL_EXPORTER_OTLP_ENDPOINT=${receiver.endpoint}`,
        `OTEL_EXPORTER_OTLP_HEADERS=x-api-key=${HEADER_SECRET}`,
        'OTEL_SERVICE_NAME=integration-api',
        '',
      ].join('\n'),
    )
    const outdir = join(app, 'bundle')
    await run(
      join(app, 'node_modules', '.bin', 'wrangler'),
      ['deploy', '--dry-run', '--outdir', outdir],
      { cwd: app, env },
    ).catch((error) => {
      throw failed(error)
    })
    const bundle = await readFile(join(outdir, 'index.js'), 'utf8')
    expect(bundle).not.toMatch(/from ["']node:/)
    const port = await freePort()
    const inspectorPort = await freePort()
    const child = spawn(
      join(app, 'node_modules', '.bin', 'wrangler'),
      [
        'dev',
        '--ip',
        '127.0.0.1',
        '--port',
        String(port),
        '--inspector-port',
        String(inspectorPort),
      ],
      { cwd: app, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    const state = collectOutput(child)
    try {
      const base = `http://127.0.0.1:${port}`
      await waitForHealth(base, child, state)
      receiver.received.length = 0
      const response = await fetch(`${base}/health?token=${QUERY_SECRET}`, {
        headers: { authorization: 'Bearer caller-secret' },
      })
      expect(response.status).toBe(200)

      await assertExported(receiver, 3500)
      expect(receiver.received.map((entry) => entry.body).join('')).not.toContain('caller-secret')
    } finally {
      await killGroup(child)
    }
  })

  it('workers: scheduler and queue handlers wrapped by telemetry typecheck and pass', {
    timeout: 600_000,
  }, async () => {
    await makeApp(
      [],
      [
        ['scheduler', 'native'],
        ['queue', 'cloudflare-queues'],
      ],
    )
  })
})

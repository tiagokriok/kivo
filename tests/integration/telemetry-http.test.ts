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

type OtlpAttribute = { key: string; value: { stringValue?: string; intValue?: string | number } }

type OtlpSpan = {
  name: string
  kind: number
  traceId: string
  spanId: string
  parentSpanId?: string
  status?: { code?: number }
  attributes?: OtlpAttribute[]
}

const attribute = (span: OtlpSpan, key: string) => {
  const value = span.attributes?.find((candidate) => candidate.key === key)?.value
  return value?.stringValue ?? (value?.intValue === undefined ? undefined : Number(value.intValue))
}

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
  const waitForSpans = async (names: string[], timeoutMs = 30_000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const found = spans()
      if (names.every((name) => found.some((span) => span.name === name))) return found
      await setTimeout(100)
    }
    throw new Error(`missing spans, got ${JSON.stringify(spans().map((span) => span.name))}`)
  }
  return {
    endpoint: `http://127.0.0.1:${port}`,
    bodies,
    spans,
    waitForSpans,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

type Receiver = Awaited<ReturnType<typeof startReceiver>>

type UpstreamHit = { path: string; traceparent: string | undefined }

async function startUpstream() {
  const hits: UpstreamHit[] = []
  const server: Server = createServer((request, response) => {
    const traceparent = request.headers.traceparent
    hits.push({
      path: request.url ?? '',
      traceparent: Array.isArray(traceparent) ? traceparent[0] : traceparent,
    })
    response.setHeader('content-type', 'application/json')
    response.statusCode = request.url?.startsWith('/down') ? 503 : 200
    response.end('{"ok":true}')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  return {
    hits,
    host: `127.0.0.1:${port}`,
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

const SPAN_KIND_CLIENT = 3
const STATUS_ERROR = 2
const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-0[01]$/

const spanNamed = (spans: OtlpSpan[], name: string) => {
  const span = spans.find((candidate) => candidate.name === name)
  if (!span) throw new Error(`no span ${name}`)
  return span
}

const routes = (node: boolean, upstream: string, full: boolean) =>
  `.get('/call', async (c) => {
    const result = await getHttpClient(${node ? '' : 'c.env'}).get(${JSON.stringify(`${upstream}/ok`)})
    return c.json({ result })
  })
${
  full
    ? `  .get('/billing', async (c) => {
    const result = await getHttpClient(${node ? 'undefined' : 'c.env'}, 'billing').get('/billing-ok')
    return c.json({ result })
  })
`
    : ''
}  .get('/down', async (c) => {
    try {
      await getHttpClient(${node ? '' : 'c.env'}).get(${JSON.stringify(`${upstream}/down`)}${
        full
          ? ', {\n        retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 5 },\n      }'
          : ''
      })
    } catch {
      return c.json({ failed: true }, 502)
    }
    return c.json({ failed: false })
  })
  .get('/health'`

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')('telemetry http (integration)', () => {
  const roots: string[] = []
  const closers: (() => Promise<void>)[] = []

  afterAll(async () => {
    await Promise.all(closers.map((close) => close()))
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
  })

  async function makeApp(flags: string[], upstream: string, full = true) {
    const root = await mkdtemp(join(tmpdir(), 'kivo-telemetry-http-'))
    roots.push(root)
    const created = await runCli(
      ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', ...flags],
      { cwd: root },
    )
    expect(created.code).toBe(0)
    const app = join(root, 'my-api')
    const installs: [string, string][] = [
      ['config', 'zod'],
      ['telemetry', 'otel'],
      ['http', 'fetch'],
      ...(full ? ([['resilience', 'native']] as [string, string][]) : []),
    ]
    for (const [name, provider] of installs) {
      const result = await runCli(['kivo', 'add', name, '--provider', provider], { cwd: app })
      expect(result.code, result.stderr).toBe(0)
    }
    if (full) {
      const generated = await runCli(
        ['kivo', 'g', 'http-client', 'billing', '--base-url', upstream],
        { cwd: app },
      )
      expect(generated.code, generated.stderr).toBe(0)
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
    const appPath = join(app, 'src/app.ts')
    const source = await readFile(appPath, 'utf8')
    const patched = `import { getHttpClient } from './shared/http/client'\n${source}`.replace(
      ".get('/health'",
      routes(flags.includes('node'), upstream, full),
    )
    expect(patched).not.toBe(source)
    await writeFile(appPath, patched)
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
      state.output = `${state.output}${chunk}`.slice(-4000)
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

  async function assertTraces(base: string, receiver: Receiver, upstream: Upstream, full = true) {
    expect((await fetch(`${base}/call`)).status).toBe(200)
    if (full) expect((await fetch(`${base}/billing`)).status).toBe(200)
    expect((await fetch(`${base}/down`)).status).toBe(502)

    const spans = await receiver.waitForSpans(['GET /call', 'GET /down'])
    const clients = spans.filter((span) => span.kind === SPAN_KIND_CLIENT)
    expect(clients.map((span) => span.name)).toEqual(
      expect.arrayContaining([`GET ${upstream.host}`]),
    )
    expect(clients).toHaveLength(full ? 3 : 2)

    const forRoute = (route: string) => {
      const request = spanNamed(spans, `GET ${route}`)
      const client = clients.find((span) => span.parentSpanId === request.spanId)
      if (!client) throw new Error(`no client span under ${route}`)
      expect(client.traceId).toBe(request.traceId)
      expect(attribute(client, 'http.request.method')).toBe('GET')
      expect(attribute(client, 'server.address')).toBe(upstream.host)
      return { request, client }
    }

    const call = forRoute('/call')
    expect(attribute(call.client, 'http.response.status_code')).toBe(200)
    expect(call.client.status?.code ?? 0).not.toBe(STATUS_ERROR)
    const received = upstream.hits.filter((hit) => hit.path === '/ok')
    expect(received).toHaveLength(1)
    const sent = TRACEPARENT.exec(received[0]?.traceparent ?? '')
    expect(sent?.[1]).toBe(call.request.traceId)
    expect(sent?.[2]).toBe(call.client.spanId)

    if (full) {
      const billing = forRoute('/billing')
      const billed = TRACEPARENT.exec(
        upstream.hits.find((hit) => hit.path === '/billing-ok')?.traceparent ?? '',
      )
      expect(billed?.[1]).toBe(billing.request.traceId)
      expect(billed?.[2]).toBe(billing.client.spanId)
    }

    const down = forRoute('/down')
    expect(down.client.status?.code).toBe(STATUS_ERROR)
    expect(attribute(down.client, 'error.type')).toBe('http_status')
    expect(attribute(down.client, 'http.response.status_code')).toBe(503)
    const attempts = upstream.hits.filter((hit) => hit.path === '/down')
    expect(attempts).toHaveLength(full ? 3 : 1)
    expect(new Set(attempts.map((hit) => hit.traceparent)).size).toBe(1)
    expect(TRACEPARENT.exec(attempts[0]?.traceparent ?? '')?.[2]).toBe(down.client.spanId)
  }

  type Upstream = Awaited<ReturnType<typeof startUpstream>>

  async function resources() {
    const receiver = await startReceiver()
    const upstream = await startUpstream()
    closers.push(receiver.close, upstream.close)
    return { receiver, upstream }
  }

  it('node: sends traceparent upstream and records client spans, with resilience and named clients', {
    timeout: 600_000,
  }, async () => {
    const { receiver, upstream } = await resources()
    const app = await makeApp(['--runtime', 'node'], upstream.url)
    await check(app)
    const port = await freePort()
    const server = spawnGroup(join(app, 'node_modules', '.bin', 'tsx'), ['src/index.ts'], app, {
      PORT: String(port),
      OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint,
      OTEL_SERVICE_NAME: 'integration-api',
    })
    try {
      const base = `http://127.0.0.1:${port}`
      await waitForHealth(base, server.child, server.state)
      await assertTraces(base, receiver, upstream)
      await stopGroup(server.child, 'SIGTERM')
    } finally {
      await stopGroup(server.child, 'SIGKILL')
    }
  })

  it('node: traces plain http without resilience or named clients', {
    timeout: 600_000,
  }, async () => {
    const { receiver, upstream } = await resources()
    const app = await makeApp(['--runtime', 'node'], upstream.url, false)
    await check(app)
    const port = await freePort()
    const server = spawnGroup(join(app, 'node_modules', '.bin', 'tsx'), ['src/index.ts'], app, {
      PORT: String(port),
      OTEL_EXPORTER_OTLP_ENDPOINT: receiver.endpoint,
      OTEL_SERVICE_NAME: 'integration-api',
    })
    try {
      const base = `http://127.0.0.1:${port}`
      await waitForHealth(base, server.child, server.state)
      await assertTraces(base, receiver, upstream, false)
      await stopGroup(server.child, 'SIGTERM')
    } finally {
      await stopGroup(server.child, 'SIGKILL')
    }
  })

  it('workers: sends traceparent upstream and records client spans under wrangler dev', {
    timeout: 600_000,
  }, async () => {
    const { receiver, upstream } = await resources()
    const app = await makeApp([], upstream.url)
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
    await run('npm', ['install', '--no-audit', '--no-fund', '-D', '@types/node'], {
      cwd: app,
      env,
    })
    const tsconfigPath = join(app, 'tsconfig.json')
    const tsconfig = JSON.parse(await readFile(tsconfigPath, 'utf8'))
    tsconfig.compilerOptions.types = [...tsconfig.compilerOptions.types, 'node']
    await writeFile(tsconfigPath, `${JSON.stringify(tsconfig, null, 2)}\n`)
    await run('npm', ['run', 'typecheck'], { cwd: app, env }).catch((error) => {
      throw failed(error)
    })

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
      await assertTraces(base, receiver, upstream)
    } finally {
      await stopGroup(server.child, 'SIGKILL')
    }
  })
})

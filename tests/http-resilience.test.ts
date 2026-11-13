import { execFile } from 'node:child_process'
import { access, mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import type { Manifest } from '../packages/cli/src/manifest.js'
import { renderManifestFiles } from '../packages/cli/src/render.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const run = promisify(execFile)
const makeTempDir = useTempDirs()
const biome = join(import.meta.dirname, '../node_modules/.bin/biome')

const PORT = 'src/shared/ports/http.port.ts'
const ADAPTER = 'src/shared/adapters/fetch-http.adapter.ts'
const CLIENT = 'src/shared/http/client.ts'
const TEST = 'src/shared/adapters/fetch-http.adapter.test.ts'
const CONFIG = 'src/config.ts'
const RESILIENCE_INDEX = 'src/shared/resilience/index.ts'
const HTTP_FILES = [PORT, ADAPTER, CLIENT, TEST]

const manifestFor = (runtime: Manifest['runtime'], resilience: boolean): Manifest => ({
  version: 1,
  runtime,
  validation: 'zod',
  modules: {},
  capabilities: {
    config: { provider: 'zod' },
    http: { provider: 'fetch' },
    ...(resilience ? { resilience: { provider: 'native' } } : {}),
  },
  jobs: [],
  schedules: [],
  listeners: [],
  httpClients: [],
  websockets: [],
  mcpTools: [],
  files: {},
})

async function makeProject(...flags: string[]) {
  const cwd = await makeTempDir()
  await runCli(['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', ...flags], {
    cwd,
  })
  return join(cwd, 'my-api')
}

const kivo = (root: string, ...args: string[]) => runCli(['kivo', ...args], { cwd: root })
const exists = (root: string, path: string) =>
  access(join(root, path)).then(
    () => true,
    () => false,
  )
const providerOf = (name: string) => (name === 'http' ? 'fetch' : 'native')

type HttpClient = {
  get(url: string, options?: Record<string, unknown>): Promise<unknown>
  post(url: string, body?: unknown, options?: Record<string, unknown>): Promise<unknown>
  put(url: string, body?: unknown, options?: Record<string, unknown>): Promise<unknown>
  patch(url: string, body?: unknown, options?: Record<string, unknown>): Promise<unknown>
  delete(url: string, options?: Record<string, unknown>): Promise<unknown>
}
type Api = { createFetchHttpClient: (options: Record<string, unknown>) => HttpClient }

async function loadGenerated(resilience = true) {
  const dir = await makeTempDir()
  const files = renderManifestFiles(manifestFor('node', resilience))
  await symlink(join(import.meta.dirname, '../node_modules'), join(dir, 'node_modules'))
  const paths = [
    CONFIG,
    PORT,
    ADAPTER,
    ...Object.keys(files).filter((path) => path.includes('resilience/')),
  ]
  for (const path of paths) {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), files[path] as string)
  }
  return (await import(join(dir, ADAPTER))) as Api
}

const stubFetch = (respond: (call: number) => Response | Promise<Response>) => {
  const calls: { url: string; method?: string }[] = []
  const fetchStub = (async (input: string | URL | Request, init?: RequestInit) => {
    init?.signal?.throwIfAborted()
    calls.push({ url: String(input), method: init?.method })
    return respond(calls.length)
  }) as typeof fetch
  return { calls, fetchStub }
}
const failure = (promise: Promise<unknown>) => promise.catch((caught: unknown) => caught)
const unavailable = () => new Response('x', { status: 503 })
const fast = { baseDelayMs: 1, maxDelayMs: 5 }
const TARGET = 'https://x.test/a'

describe('http + resilience wiring', () => {
  it.each([
    ['resilience then http', ['resilience', 'http']],
    ['http then resilience', ['http', 'resilience']],
  ] as const)('installs in either order: %s', async (_label, order) => {
    const root = await makeProject('--runtime', 'node')
    await kivo(root, 'add', 'config', '--provider', 'zod')
    for (const name of order) {
      const result = await kivo(root, 'add', name, '--provider', providerOf(name))
      expect(result.code, result.stderr).toBe(0)
    }

    for (const path of [...HTTP_FILES, RESILIENCE_INDEX]) {
      expect(await exists(root, path), path).toBe(true)
    }
    const again = await kivo(root, 'add', 'http', '--provider', 'fetch')
    expect(again.code).toBe(0)
    expect(again.stdout).not.toMatch(/^(create|update|delete|conflict) /m)
  })

  it('both orders produce identical files', async () => {
    const read = async (order: string[]) => {
      const root = await makeProject('--runtime', 'node')
      await kivo(root, 'add', 'config', '--provider', 'zod')
      for (const name of order) await kivo(root, 'add', name, '--provider', providerOf(name))
      return Promise.all(HTTP_FILES.map((path) => readFile(join(root, path), 'utf8')))
    }

    expect(await read(['http', 'resilience'])).toEqual(await read(['resilience', 'http']))
  })

  it('reports a conflict instead of overwriting an edited adapter when resilience arrives', async () => {
    const root = await makeProject('--runtime', 'node')
    await kivo(root, 'add', 'config', '--provider', 'zod')
    await kivo(root, 'add', 'http', '--provider', 'fetch')
    const adapter = join(root, ADAPTER)
    const edited = `${await readFile(adapter, 'utf8')}\nexport const mine = 1\n`
    await writeFile(adapter, edited)

    const result = await kivo(root, 'add', 'resilience', '--provider', 'native')

    expect(result.stdout).toContain(`conflict ${ADAPTER}`)
    expect(await readFile(adapter, 'utf8')).toBe(edited)
  })

  it('without resilience retry and breaker options do nothing and nothing references it', async () => {
    const { createFetchHttpClient } = await loadGenerated(false)
    const upstream = stubFetch(unavailable)

    const error = await failure(
      createFetchHttpClient({ fetch: upstream.fetchStub, retry: fast, breaker: {} }).get(TARGET),
    )

    expect(error).toMatchObject({ code: 'http_status', status: 503 })
    expect(upstream.calls).toHaveLength(1)
    const files = renderManifestFiles(manifestFor('node', false))
    expect(Object.keys(files).some((path) => path.includes('resilience'))).toBe(false)
    for (const path of [PORT, ADAPTER, TEST]) {
      expect(files[path]).not.toMatch(/resilience|circuit_open/)
    }
  })

  it('renders byte-identical to biome format with resilience', async () => {
    const dir = await makeTempDir()
    await writeFile(
      join(dir, 'biome.json'),
      JSON.stringify({
        formatter: { indentStyle: 'space', indentWidth: 2, lineWidth: 100 },
        javascript: { formatter: { quoteStyle: 'single', semicolons: 'asNeeded' } },
        linter: { enabled: false },
        assist: { actions: { source: { organizeImports: 'on' } } },
      }),
    )
    const paths: string[] = []
    for (const runtime of ['node', 'cloudflare-workers'] as const) {
      const files = renderManifestFiles(manifestFor(runtime, true))
      for (const [index, path] of [PORT, ADAPTER, CLIENT, TEST].entries()) {
        const file = join(dir, `${runtime}-${index}.ts`)
        await writeFile(file, files[path] as string)
        paths.push(file)
      }
    }

    await expect(run(biome, ['check', '--config-path', dir, ...paths])).resolves.toBeDefined()
  })
})

describe('retry', () => {
  it.each(['get', 'put', 'delete'] as const)(
    'retries idempotent %s on 5xx until success',
    async (method) => {
      const { createFetchHttpClient } = await loadGenerated()
      const upstream = stubFetch((n) => (n < 3 ? unavailable() : Response.json({ ok: n })))
      const http = createFetchHttpClient({ fetch: upstream.fetchStub, retry: fast })

      const result = method === 'put' ? await http.put(TARGET, {}) : await http[method](TARGET)

      expect(result).toEqual({ ok: 3 })
      expect(upstream.calls).toHaveLength(3)
    },
  )

  it('retries network errors and timeouts', async () => {
    const { createFetchHttpClient } = await loadGenerated()
    const flaky = stubFetch((n) => {
      if (n === 1) throw new TypeError('fetch failed')
      return Response.json({ n })
    })
    const hang = (async (_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
      })) as typeof fetch

    const result = await createFetchHttpClient({ fetch: flaky.fetchStub, retry: fast }).get(TARGET)
    const timedOut = await failure(
      createFetchHttpClient({
        fetch: hang,
        timeoutMs: 5,
        retry: { ...fast, maxAttempts: 2 },
        breaker: false,
      }).get(TARGET),
    )

    expect(result).toEqual({ n: 2 })
    expect(timedOut).toMatchObject({ code: 'timeout' })
  })

  it('retries 429 and waits out Retry-After', async () => {
    const { createFetchHttpClient } = await loadGenerated()
    const upstream = stubFetch((n) =>
      n === 1
        ? new Response('slow', { status: 429, headers: { 'retry-after': '1' } })
        : Response.json({ ok: true }),
    )
    const waits: number[] = []
    const http = createFetchHttpClient({
      fetch: upstream.fetchStub,
      retry: { ...fast, maxDelayMs: 5_000, sleep: async (ms: number) => void waits.push(ms) },
    })

    await http.get(TARGET)

    expect(upstream.calls).toHaveLength(2)
    expect(waits[0]).toBeGreaterThanOrEqual(1_000)
  })

  it('does not retry 4xx, invalid bodies or POST and PATCH by default', async () => {
    const { createFetchHttpClient } = await loadGenerated()
    const notFound = stubFetch(() => new Response('x', { status: 404 }))
    const html = stubFetch(() => new Response('<html>'))
    const down = stubFetch(unavailable)

    await failure(createFetchHttpClient({ fetch: notFound.fetchStub, retry: fast }).get(TARGET))
    await failure(createFetchHttpClient({ fetch: html.fetchStub, retry: fast }).get(TARGET))
    const writer = createFetchHttpClient({ fetch: down.fetchStub, retry: fast, breaker: false })
    await failure(writer.post(TARGET, {}))
    await failure(writer.patch(TARGET, {}))

    expect(notFound.calls).toHaveLength(1)
    expect(html.calls).toHaveLength(1)
    expect(down.calls).toHaveLength(2)
  })

  it('retries POST only with the per-call opt-in', async () => {
    const { createFetchHttpClient } = await loadGenerated()
    const upstream = stubFetch((n) =>
      n < 2 ? new Response('x', { status: 502 }) : Response.json({ ok: true }),
    )
    const http = createFetchHttpClient({ fetch: upstream.fetchStub, retry: fast })

    const result = await http.post(TARGET, { a: 1 }, { retry: true })

    expect(result).toEqual({ ok: true })
    expect(upstream.calls).toHaveLength(2)
  })

  it('lets a call turn retry off or cap attempts, and a client turn it off', async () => {
    const { createFetchHttpClient } = await loadGenerated()
    const off = stubFetch(unavailable)
    const capped = stubFetch(unavailable)
    const never = stubFetch(unavailable)
    const client = (stub: ReturnType<typeof stubFetch>, retry: unknown) =>
      createFetchHttpClient({ fetch: stub.fetchStub, retry, breaker: false })

    await failure(client(off, fast).get(TARGET, { retry: false }))
    await failure(client(capped, fast).get(TARGET, { retry: { maxAttempts: 2 } }))
    await failure(client(never, false).get(TARGET))

    expect(off.calls).toHaveLength(1)
    expect(capped.calls).toHaveLength(2)
    expect(never.calls).toHaveLength(1)
  })

  it('stops retrying when the caller aborts', async () => {
    const { createFetchHttpClient } = await loadGenerated()
    const controller = new AbortController()
    const reason = new Error('stop')
    const upstream = stubFetch(() => {
      controller.abort(reason)
      return unavailable()
    })

    const error = await failure(
      createFetchHttpClient({ fetch: upstream.fetchStub, retry: fast }).get(TARGET, {
        signal: controller.signal,
      }),
    )

    expect(error).toBe(reason)
    expect(upstream.calls).toHaveLength(1)
  })
})

describe('circuit breaker', () => {
  const breaker = { failureThreshold: 2, coolDownMs: 50 }

  it('opens after repeated failures and surfaces circuit_open without calling upstream', async () => {
    const { createFetchHttpClient } = await loadGenerated()
    const upstream = stubFetch(unavailable)
    const http = createFetchHttpClient({ fetch: upstream.fetchStub, retry: false, breaker })

    await failure(http.get(TARGET))
    await failure(http.get(TARGET))
    const open = await failure(http.get(TARGET))

    expect(open).toMatchObject({
      name: 'HttpError',
      code: 'circuit_open',
      method: 'GET',
      url: TARGET,
    })
    expect(upstream.calls).toHaveLength(2)
  })

  it('recovers after the cool down when the upstream is healthy again', async () => {
    const { createFetchHttpClient } = await loadGenerated()
    let healthy = false
    const upstream = stubFetch(() => (healthy ? Response.json({ ok: true }) : unavailable()))
    const http = createFetchHttpClient({ fetch: upstream.fetchStub, retry: false, breaker })
    await failure(http.get(TARGET))
    await failure(http.get(TARGET))
    expect(await failure(http.get(TARGET))).toMatchObject({ code: 'circuit_open' })

    healthy = true
    await new Promise((resolve) => setTimeout(resolve, 80))

    expect(await http.get(TARGET)).toEqual({ ok: true })
    expect(await http.get(TARGET)).toEqual({ ok: true })
  })

  it('ignores client errors and keeps one breaker per client', async () => {
    const { createFetchHttpClient } = await loadGenerated()
    const notFound = stubFetch(() => new Response('x', { status: 404 }))
    const down = stubFetch(unavailable)
    const ok = stubFetch(() => Response.json({ ok: true }))
    const options = { retry: false, breaker }
    const clientErrors = createFetchHttpClient({ fetch: notFound.fetchStub, ...options })
    const failing = createFetchHttpClient({ fetch: down.fetchStub, ...options })
    const sibling = createFetchHttpClient({ fetch: ok.fetchStub, ...options })

    for (let i = 0; i < 4; i++) {
      expect(await failure(clientErrors.get(TARGET))).toMatchObject({ status: 404 })
    }
    await failure(failing.get(TARGET))
    await failure(failing.get(TARGET))

    expect(await failure(failing.get(TARGET))).toMatchObject({ code: 'circuit_open' })
    expect(await sibling.get(TARGET)).toEqual({ ok: true })
  })

  it('counts one failure per logical call, not per attempt', async () => {
    const { createFetchHttpClient } = await loadGenerated()
    const upstream = stubFetch(unavailable)
    const http = createFetchHttpClient({
      fetch: upstream.fetchStub,
      retry: fast,
      breaker: { failureThreshold: 5, coolDownMs: 60_000 },
    })

    const first = await failure(http.get(TARGET))
    await failure(http.get(TARGET))
    const third = await failure(http.get(TARGET))

    expect(first).toMatchObject({ code: 'http_status', status: 503 })
    expect(third).toMatchObject({ code: 'http_status', status: 503 })
    expect(upstream.calls).toHaveLength(9)
  })

  it('surfaces the last upstream error from the call that trips and keeps it as the cause', async () => {
    const { createFetchHttpClient } = await loadGenerated()
    const upstream = stubFetch(unavailable)
    const http = createFetchHttpClient({
      fetch: upstream.fetchStub,
      retry: fast,
      breaker: { failureThreshold: 1, coolDownMs: 60_000 },
    })

    const tripping = await failure(http.get(TARGET))
    const open = (await failure(http.get(TARGET))) as { code: string; cause: unknown }

    expect(tripping).toMatchObject({ code: 'http_status', status: 503 })
    expect(open.code).toBe('circuit_open')
    expect(open.cause).toMatchObject({ code: 'http_status', status: 503 })
    expect(upstream.calls).toHaveLength(3)
  })

  it('retries 429 but never counts it against the breaker', async () => {
    const { createFetchHttpClient } = await loadGenerated()
    const upstream = stubFetch(() => new Response('slow', { status: 429 }))
    const http = createFetchHttpClient({
      fetch: upstream.fetchStub,
      retry: fast,
      breaker: { failureThreshold: 2, coolDownMs: 60_000 },
    })

    for (let i = 0; i < 4; i++) {
      expect(await failure(http.get(TARGET))).toMatchObject({ code: 'http_status', status: 429 })
    }

    expect(upstream.calls).toHaveLength(12)
  })

  it('does not close a half-open circuit on a bad url or an aborted call', async () => {
    const { createFetchHttpClient } = await loadGenerated()
    const upstream = stubFetch(unavailable)
    const http = createFetchHttpClient({
      fetch: upstream.fetchStub,
      retry: false,
      breaker: { failureThreshold: 2, coolDownMs: 50 },
    })
    await failure(http.get(TARGET))
    await failure(http.get(TARGET))
    await new Promise((resolve) => setTimeout(resolve, 80))
    const controller = new AbortController()
    const reason = new Error('stop')
    controller.abort(reason)

    expect(await failure(http.get('not a url'))).toBeInstanceOf(TypeError)
    expect(await failure(http.get(TARGET, { signal: controller.signal }))).toBe(reason)
    expect(await failure(http.get(TARGET))).toMatchObject({ code: 'http_status' })

    expect(await failure(http.get(TARGET))).toMatchObject({ code: 'circuit_open' })
  })

  it('does not close a half-open circuit on a client error response', async () => {
    const { createFetchHttpClient } = await loadGenerated()
    let status = 503
    const upstream = stubFetch(() => new Response('x', { status }))
    const http = createFetchHttpClient({
      fetch: upstream.fetchStub,
      retry: false,
      breaker: { failureThreshold: 2, coolDownMs: 50 },
    })
    await failure(http.get(TARGET))
    await failure(http.get(TARGET))
    await new Promise((resolve) => setTimeout(resolve, 80))
    status = 404

    expect(await failure(http.get(TARGET))).toMatchObject({ status: 404 })
    status = 503
    await failure(http.get(TARGET))

    expect(await failure(http.get(TARGET))).toMatchObject({ code: 'circuit_open' })
  })

  it('does not retry circuit_open and can be disabled', async () => {
    const { createFetchHttpClient } = await loadGenerated()
    const upstream = stubFetch(unavailable)
    const http = createFetchHttpClient({
      fetch: upstream.fetchStub,
      retry: fast,
      breaker: { failureThreshold: 1, coolDownMs: 60_000 },
    })
    const unprotected = stubFetch(unavailable)
    const plain = createFetchHttpClient({
      fetch: unprotected.fetchStub,
      retry: false,
      breaker: false,
    })

    await failure(http.get(TARGET))
    const second = await failure(http.get(TARGET))
    for (let i = 0; i < 8; i++) await failure(plain.get(TARGET))

    expect(second).toMatchObject({ code: 'circuit_open' })
    expect(upstream.calls).toHaveLength(3)
    expect(unprotected.calls).toHaveLength(8)
  })
})

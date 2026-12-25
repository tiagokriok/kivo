import { execFile } from 'node:child_process'
import { access, mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { capabilities } from '../packages/cli/src/capabilities.js'
import type { Manifest } from '../packages/cli/src/manifest.js'
import { renderManifestFiles } from '../packages/cli/src/render.js'
import { versions } from '../packages/cli/src/versions.js'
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
const PATHS = [PORT, ADAPTER, CLIENT, TEST]

const manifestFor = (runtime: Manifest['runtime']): Manifest => ({
  version: 1,
  runtime,
  validation: 'zod',
  modules: {},
  capabilities: { config: { provider: 'zod' }, http: { provider: 'fetch' } },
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

type HttpClient = {
  get(url: string, options?: Record<string, unknown>): Promise<unknown>
  post(url: string, body?: unknown, options?: Record<string, unknown>): Promise<unknown>
  put(url: string, body?: unknown, options?: Record<string, unknown>): Promise<unknown>
  patch(url: string, body?: unknown, options?: Record<string, unknown>): Promise<unknown>
  delete(url: string, options?: Record<string, unknown>): Promise<unknown>
}
type Api = {
  createFetchHttpClient: (options: Record<string, unknown>) => HttpClient
  createHttpClient: (env: Record<string, string>, options?: Record<string, unknown>) => HttpClient
}
type HttpErrorLike = {
  code: string
  status?: number
  method: string
  url: string
  headers: Record<string, string>
  message: string
}

async function loadGenerated(runtime: Manifest['runtime'] = 'node') {
  const dir = await makeTempDir()
  const files = renderManifestFiles(manifestFor(runtime))
  await symlink(join(import.meta.dirname, '../node_modules'), join(dir, 'node_modules'))
  for (const path of [CONFIG, PORT, ADAPTER]) {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), files[path] as string)
  }
  const adapter = (await import(join(dir, ADAPTER))) as Api
  const port = (await import(join(dir, PORT))) as {
    HttpError: new (...args: never[]) => Error
  }
  return { ...adapter, HttpError: port.HttpError }
}

type Call = { url: string; init: RequestInit }
const stubFetch = (respond: (call: Call) => Response | Promise<Response>) => {
  const calls: Call[] = []
  const fetchStub = (async (input: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} }
    calls.push(call)
    return respond(call)
  }) as typeof fetch
  return { calls, fetchStub }
}
const failure = (promise: Promise<unknown>) =>
  promise.catch((caught: unknown) => caught as HttpErrorLike)

const hangingFetch = (async (_input: string | URL | Request, init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
  })) as typeof fetch

describe('http fetch capability', () => {
  it('registers for both runtimes, requires config, pins zod', () => {
    const provider = capabilities.http?.providers.fetch

    expect(provider?.runtimes).toEqual(['cloudflare-workers', 'node'])
    expect(provider?.requires?.capabilities).toEqual(['config'])
    expect(provider?.dependencies).toEqual([`zod@${versions.zod}`])
  })

  it('exits 2 without config', async () => {
    const root = await makeProject('--runtime', 'node')

    const result = await kivo(root, 'add', 'http', '--provider', 'fetch')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('http requires config. Run: kivo add config --provider zod')
  })

  it.each([[[]], [['--runtime', 'node']]])(
    'adds port, adapter, client and test with flags %j',
    async (flags) => {
      const root = await makeProject(...flags)
      await kivo(root, 'add', 'config', '--provider', 'zod')

      const added = await kivo(root, 'add', 'http', '--provider', 'fetch')

      expect(added.code, added.stderr).toBe(0)
      for (const path of PATHS) expect(await exists(root, path), path).toBe(true)
      const manifest = JSON.parse(await readFile(join(root, '.kivo/manifest.json'), 'utf8'))
      expect(manifest.capabilities.http).toEqual({ provider: 'fetch' })
    },
  )

  it('is a no-op on rerun', async () => {
    const root = await makeProject('--runtime', 'node')
    await kivo(root, 'add', 'config', '--provider', 'zod')
    await kivo(root, 'add', 'http', '--provider', 'fetch')

    const result = await kivo(root, 'add', 'http', '--provider', 'fetch')

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).not.toMatch(/^(create|update|delete) /m)
  })

  it('hints the managed client and config fields', async () => {
    const root = await makeProject('--runtime', 'node')
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'http', '--provider', 'fetch')

    expect(result.stdout).toContain('getHttpClient')
    expect(result.stdout).toContain('HTTP_BASE_URL')
  })

  it('renders byte-identical to biome format', async () => {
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
      const files = renderManifestFiles(manifestFor(runtime))
      for (const [index, path] of [PORT, ADAPTER, CLIENT, TEST, CONFIG].entries()) {
        const file = join(dir, `${runtime}-${index}.ts`)
        await writeFile(file, files[path] as string)
        paths.push(file)
      }
    }

    await expect(run(biome, ['check', '--config-path', dir, ...paths])).resolves.toBeDefined()
  })
})

describe('generated fetch http client', () => {
  it('sends JSON bodies, joins the base url and appends query', async () => {
    const { createFetchHttpClient } = await loadGenerated()
    const { calls, fetchStub } = stubFetch(() => Response.json({ id: 1 }))
    const http = createFetchHttpClient({ baseUrl: 'https://api.test/v1/', fetch: fetchStub })

    const result = await http.post(
      '/users',
      { name: 'Ada' },
      { query: { page: 2, skip: undefined } },
    )

    expect(result).toEqual({ id: 1 })
    expect(calls[0]?.url).toBe('https://api.test/v1/users?page=2')
    expect(calls[0]?.init.method).toBe('POST')
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ name: 'Ada' })
    expect(new Headers(calls[0]?.init.headers).get('content-type')).toBe('application/json')
  })

  it('keeps default headers off requests to another origin', async () => {
    const { createFetchHttpClient } = await loadGenerated()
    const { calls, fetchStub } = stubFetch(() => Response.json({}))
    const http = createFetchHttpClient({
      baseUrl: 'https://api.test/v1',
      headers: { authorization: 'Bearer secret' },
      fetch: fetchStub,
    })

    await http.get('/users')
    await http.get('https://api.test/v1/users?page=2')
    await http.get('https://elsewhere.test/users')
    await http.get('http://api.test/v1/users')
    await http.get('https://elsewhere.test/users', { headers: { authorization: 'Bearer own' } })

    const sent = calls.map((call) => new Headers(call.init.headers).get('authorization'))
    expect(sent).toEqual(['Bearer secret', 'Bearer secret', null, null, 'Bearer own'])
  })

  it.each(['get', 'put', 'patch', 'delete'] as const)('uses the %s method', async (method) => {
    const { createFetchHttpClient } = await loadGenerated()
    const { calls, fetchStub } = stubFetch(() => Response.json({}))
    const http = createFetchHttpClient({ fetch: fetchStub })

    if (method === 'get' || method === 'delete') await http[method]('https://x.test/a')
    else await http[method]('https://x.test/a', { a: 1 })

    expect(calls[0]?.init.method).toBe(method.toUpperCase())
  })

  it('keeps absolute urls even with a base url', async () => {
    const { createFetchHttpClient } = await loadGenerated()
    const { calls, fetchStub } = stubFetch(() => Response.json({}))

    await createFetchHttpClient({ baseUrl: 'https://api.test', fetch: fetchStub }).get(
      'https://other.test/x',
    )

    expect(calls[0]?.url).toBe('https://other.test/x')
  })

  it('returns undefined for empty bodies', async () => {
    const { createFetchHttpClient } = await loadGenerated()
    const { fetchStub } = stubFetch(() => new Response(null, { status: 204 }))

    expect(await createFetchHttpClient({ fetch: fetchStub }).delete('https://x.test/a')).toBe(
      undefined,
    )
  })

  it('parses with a zod schema and rejects a mismatch as invalid_body', async () => {
    const { createFetchHttpClient } = await loadGenerated()
    const { z } = await import('zod')
    const schema = z.object({ id: z.number() })
    const good = stubFetch(() => Response.json({ id: 1 }))
    const bad = stubFetch(() => Response.json({ id: 'x' }))

    expect(
      await createFetchHttpClient({ fetch: good.fetchStub }).get('https://x.test/a', { schema }),
    ).toEqual({ id: 1 })
    const error = await failure(
      createFetchHttpClient({ fetch: bad.fetchStub }).get('https://x.test/a', { schema }),
    )
    expect(error).toMatchObject({ name: 'HttpError', code: 'invalid_body', method: 'GET' })
  })

  it('maps non-json bodies to invalid_body', async () => {
    const { createFetchHttpClient } = await loadGenerated()
    const { fetchStub } = stubFetch(() => new Response('<html>', { status: 200 }))

    const error = await failure(createFetchHttpClient({ fetch: fetchStub }).get('https://x.test/a'))

    expect(error).toMatchObject({ code: 'invalid_body', status: 200 })
  })

  it('maps non-2xx to http_status with status, method and url', async () => {
    const { createFetchHttpClient, HttpError } = await loadGenerated()
    const { fetchStub } = stubFetch(() => Response.json({ error: 'no' }, { status: 503 }))

    const error = await failure(
      createFetchHttpClient({ fetch: fetchStub }).put('https://x.test/a', {}),
    )

    expect(error).toBeInstanceOf(HttpError)
    expect(error).toMatchObject({
      code: 'http_status',
      status: 503,
      method: 'PUT',
      url: 'https://x.test/a',
    })
  })

  it('maps fetch rejections to network', async () => {
    const { createFetchHttpClient } = await loadGenerated()
    const fetchStub = (async () => {
      throw new TypeError('fetch failed')
    }) as typeof fetch

    const error = await failure(createFetchHttpClient({ fetch: fetchStub }).get('https://x.test/a'))

    expect(error).toMatchObject({ code: 'network', method: 'GET', url: 'https://x.test/a' })
  })

  it('times out with the default and with a per-call override', async () => {
    const { createFetchHttpClient } = await loadGenerated()
    const http = createFetchHttpClient({ fetch: hangingFetch, timeoutMs: 20 })

    const byDefault = await failure(http.get('https://x.test/slow'))
    const override = await failure(http.get('https://x.test/slow', { timeoutMs: 5 }))

    expect(byDefault).toMatchObject({ code: 'timeout', method: 'GET' })
    expect(override).toMatchObject({ code: 'timeout' })
  })

  it('rethrows the caller abort reason instead of an HttpError', async () => {
    const { createFetchHttpClient } = await loadGenerated()
    const controller = new AbortController()
    const reason = new Error('stop')
    const pending = failure(
      createFetchHttpClient({ fetch: hangingFetch }).get('https://x.test/slow', {
        signal: controller.signal,
      }),
    )
    controller.abort(reason)

    expect(await pending).toBe(reason)
  })

  it('throws a TypeError for an invalid url without calling fetch', async () => {
    const { createFetchHttpClient, HttpError } = await loadGenerated()
    const { calls, fetchStub } = stubFetch(() => Response.json({}))

    const error = await failure(createFetchHttpClient({ fetch: fetchStub }).get('not a url'))

    expect(error).toBeInstanceOf(TypeError)
    expect(error).not.toBeInstanceOf(HttpError)
    expect(calls).toHaveLength(0)
  })

  it('exposes retry-after on http_status errors', async () => {
    const { createFetchHttpClient } = await loadGenerated()
    const limited = stubFetch(
      () => new Response('slow down', { status: 429, headers: { 'retry-after': '30' } }),
    )
    const plain = stubFetch(() => new Response('x', { status: 500 }))

    const withHeader = (await failure(
      createFetchHttpClient({ fetch: limited.fetchStub }).get('https://x.test/a'),
    )) as HttpErrorLike & { retryAfter?: string }
    const without = (await failure(
      createFetchHttpClient({ fetch: plain.fetchStub }).get('https://x.test/a'),
    )) as HttpErrorLike & { retryAfter?: string }

    expect(withHeader.retryAfter).toBe('30')
    expect(without.retryAfter).toBeUndefined()
  })

  it('redacts whole header name segments only', async () => {
    const { createFetchHttpClient } = await loadGenerated()
    const { fetchStub } = stubFetch(() => new Response('no', { status: 400 }))

    const error = (await failure(
      createFetchHttpClient({ fetch: fetchStub }).get('https://x.test/a', {
        headers: {
          author: 'ada',
          'x-signal': 'on',
          'x-api-key': 'k',
          authorization: 'Bearer t',
          'x-auth-token': 't',
          cookie: 'c',
        },
      }),
    )) as HttpErrorLike

    expect(error.headers.author).toBe('ada')
    expect(error.headers['x-signal']).toBe('on')
    for (const name of ['x-api-key', 'authorization', 'x-auth-token', 'cookie']) {
      expect(error.headers[name], name).toBe('[redacted]')
    }
  })

  it('redacts camelCase query names by segment', async () => {
    const { createFetchHttpClient } = await loadGenerated()
    const { fetchStub } = stubFetch(() => new Response('no', { status: 400 }))

    const error = (await failure(
      createFetchHttpClient({ fetch: fetchStub }).get(
        'https://x.test/a?accessToken=v1&apiKey=v2&clientSecret=v3&author=ada&signal=on',
      ),
    )) as HttpErrorLike

    for (const value of ['v1', 'v2', 'v3']) expect(error.url).not.toContain(value)
    expect(error.url).toContain('author=ada')
    expect(error.url).toContain('signal=on')
  })

  it('redacts auth headers and credentials in errors', async () => {
    const { createFetchHttpClient } = await loadGenerated()
    const { fetchStub } = stubFetch(() => new Response('no', { status: 401 }))
    const http = createFetchHttpClient({
      fetch: fetchStub,
      headers: { authorization: 'Bearer secret-token' },
    })

    const error = (await failure(
      http.get('https://user:pw@x.test/a?api_key=k1&page=1', {
        headers: { 'X-Api-Key': 'secret-key', accept: 'text/plain' },
      }),
    )) as HttpErrorLike
    const serialized = JSON.stringify(error) + error.message + error.url

    expect(error.headers.authorization).toBe('[redacted]')
    expect(error.headers['x-api-key']).toBe('[redacted]')
    expect(error.headers.accept).toBe('text/plain')
    expect(serialized).not.toContain('secret-token')
    expect(serialized).not.toContain('secret-key')
    expect(serialized).not.toContain('pw@')
    expect(serialized).not.toContain('k1')
    expect(error.url).toContain('page=1')
  })

  it('reads base url from config', async () => {
    const { createHttpClient } = await loadGenerated()
    const { calls, fetchStub } = stubFetch(() => Response.json({}))

    await createHttpClient(
      { HTTP_BASE_URL: 'https://cfg.test/api', HTTP_TIMEOUT_MS: '1500' },
      { fetch: fetchStub },
    ).get('/ping')

    expect(calls[0]?.url).toBe('https://cfg.test/api/ping')
  })

  it('rejects an invalid HTTP_BASE_URL', async () => {
    const { createHttpClient } = await loadGenerated()

    expect(() => createHttpClient({ HTTP_BASE_URL: 'not a url' })).toThrow(/HTTP_BASE_URL/)
  })
})

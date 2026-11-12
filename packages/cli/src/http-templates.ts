import type { Manifest } from './manifest.js'

export const HTTP_PORT_PATH = 'src/shared/ports/http.port.ts'
export const FETCH_HTTP_ADAPTER_PATH = 'src/shared/adapters/fetch-http.adapter.ts'
export const FETCH_HTTP_TEST_PATH = 'src/shared/adapters/fetch-http.adapter.test.ts'
export const HTTP_CLIENT_PATH = 'src/shared/http/client.ts'
export const HTTP_DEFAULT_TIMEOUT_MS = 10_000

export const httpPort = () => `import type { z } from 'zod'

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export type HttpQuery = Record<string, string | number | boolean | undefined>

export type HttpRequestOptions<S extends z.ZodType | undefined = undefined> = {
  headers?: Record<string, string>
  query?: HttpQuery
  timeoutMs?: number
  signal?: AbortSignal
  schema?: S
}

export type HttpResult<S extends z.ZodType | undefined> = S extends z.ZodType
  ? z.output<S>
  : unknown

export type HttpClient = {
  get<S extends z.ZodType | undefined = undefined>(
    url: string,
    options?: HttpRequestOptions<S>,
  ): Promise<HttpResult<S>>
  post<S extends z.ZodType | undefined = undefined>(
    url: string,
    body?: unknown,
    options?: HttpRequestOptions<S>,
  ): Promise<HttpResult<S>>
  put<S extends z.ZodType | undefined = undefined>(
    url: string,
    body?: unknown,
    options?: HttpRequestOptions<S>,
  ): Promise<HttpResult<S>>
  patch<S extends z.ZodType | undefined = undefined>(
    url: string,
    body?: unknown,
    options?: HttpRequestOptions<S>,
  ): Promise<HttpResult<S>>
  delete<S extends z.ZodType | undefined = undefined>(
    url: string,
    options?: HttpRequestOptions<S>,
  ): Promise<HttpResult<S>>
}

export type HttpErrorCode = 'timeout' | 'network' | 'http_status' | 'invalid_body'

const REDACTED = '[redacted]'
const SENSITIVE_SEGMENT =
  /(^|[-_])(auth(orization)?|token|secret|passw(or)?d|api[-_]?key|key|cookie|sig(nature)?|credential)s?($|[-_])/i

const isSensitive = (name: string) =>
  SENSITIVE_SEGMENT.test(name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase())

export function redactHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [
      name.toLowerCase(),
      isSensitive(name) ? REDACTED : value,
    ]),
  )
}

export function redactUrl(raw: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return '[invalid url]'
  }
  url.username = ''
  url.password = ''
  for (const name of [...url.searchParams.keys()]) {
    if (isSensitive(name)) url.searchParams.set(name, 'redacted')
  }
  return url.toString()
}

export type HttpErrorDetails = {
  method: HttpMethod
  url: string
  headers?: Record<string, string>
  status?: number
  retryAfter?: string
  cause?: unknown
}

export class HttpError extends Error {
  readonly code: HttpErrorCode
  readonly method: HttpMethod
  readonly url: string
  readonly status: number | undefined
  readonly retryAfter: string | undefined
  readonly headers: Record<string, string>

  constructor(code: HttpErrorCode, detail: string, details: HttpErrorDetails) {
    const url = redactUrl(details.url)
    super(\`\${details.method} \${url} failed (\${code}): \${detail}\`, { cause: details.cause })
    this.name = 'HttpError'
    this.code = code
    this.method = details.method
    this.url = url
    this.status = details.status
    this.retryAfter = details.retryAfter
    this.headers = redactHeaders(details.headers ?? {})
  }
}
`

export const fetchHttpAdapter = (manifest: Manifest) => `import type { z } from 'zod'
import { getConfig } from '../../config'
import {
  type HttpClient,
  HttpError,
  type HttpMethod,
  type HttpQuery,
  type HttpRequestOptions,
} from '../ports/http.port'

export const DEFAULT_TIMEOUT_MS = ${HTTP_DEFAULT_TIMEOUT_MS}

export type FetchHttpClientOptions = {
  baseUrl?: string
  timeoutMs?: number
  headers?: Record<string, string>
  fetch?: typeof fetch
}

const ABSOLUTE_URL = /^[a-z][a-z0-9+.-]*:\\/\\//i

export function createFetchHttpClient(options: FetchHttpClientOptions = {}): HttpClient {
  const {
    baseUrl,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    headers: defaultHeaders = {},
    fetch: fetchImpl = (input, init) => globalThis.fetch(input, init),
  } = options

  const buildUrl = (target: string, query: HttpQuery | undefined) => {
    const raw =
      ABSOLUTE_URL.test(target) || !baseUrl
        ? target
        : \`\${baseUrl.replace(/\\/+$/, '')}/\${target.replace(/^\\/+/, '')}\`
    const url = new URL(raw)
    for (const [name, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(name, String(value))
    }
    return url.toString()
  }

  async function send(
    method: HttpMethod,
    target: string,
    body: unknown,
    requestOptions: HttpRequestOptions<z.ZodType> = {},
  ): Promise<unknown> {
    const headers = new Headers({ accept: 'application/json' })
    for (const [name, value] of Object.entries(defaultHeaders)) headers.set(name, value)
    for (const [name, value] of Object.entries(requestOptions.headers ?? {})) {
      headers.set(name, value)
    }
    const details = { method, url: target, headers: Object.fromEntries(headers) }

    let payload: string | undefined
    if (body !== undefined) {
      try {
        payload = JSON.stringify(body)
      } catch (error) {
        throw new HttpError('invalid_body', 'request body is not JSON serializable', {
          ...details,
          cause: error,
        })
      }
      if (payload === undefined) {
        throw new HttpError('invalid_body', 'request body is not JSON serializable', details)
      }
      if (!headers.has('content-type')) headers.set('content-type', 'application/json')
    }

    const url = buildUrl(target, requestOptions.query)
    const located = { ...details, url, headers: Object.fromEntries(headers) }

    const limit = requestOptions.timeoutMs ?? timeoutMs
    const timeout = AbortSignal.timeout(limit)
    const signal = requestOptions.signal
      ? AbortSignal.any([requestOptions.signal, timeout])
      : timeout

    try {
      const response = await fetchImpl(url, { method, headers, body: payload, signal })
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined)
        throw new HttpError('http_status', \`responded \${response.status}\`, {
          ...located,
          status: response.status,
          retryAfter: response.headers.get('retry-after') ?? undefined,
        })
      }
      const text = await response.text()
      let value: unknown
      if (text !== '') {
        try {
          value = JSON.parse(text)
        } catch (error) {
          throw new HttpError('invalid_body', 'response is not valid JSON', {
            ...located,
            status: response.status,
            cause: error,
          })
        }
      }
      if (!requestOptions.schema) return value
      const parsed = requestOptions.schema.safeParse(value)
      if (!parsed.success) {
        const issues = parsed.error.issues
          .map((issue) => \`\${issue.path.join('.') || '(root)'}: \${issue.message}\`)
          .join(', ')
        throw new HttpError('invalid_body', \`response does not match schema: \${issues}\`, {
          ...located,
          status: response.status,
        })
      }
      return parsed.data
    } catch (error) {
      if (error instanceof HttpError) throw error
      if (requestOptions.signal?.aborted) throw requestOptions.signal.reason
      if (timeout.aborted) {
        throw new HttpError('timeout', \`no response within \${limit}ms\`, {
          ...located,
          cause: error,
        })
      }
      throw new HttpError('network', error instanceof Error ? error.message : 'request failed', {
        ...located,
        cause: error,
      })
    }
  }

  return {
    get: (url, options) => send('GET', url, undefined, options as never) as never,
    post: (url, body, options) => send('POST', url, body, options as never) as never,
    put: (url, body, options) => send('PUT', url, body, options as never) as never,
    patch: (url, body, options) => send('PATCH', url, body, options as never) as never,
    delete: (url, options) => send('DELETE', url, undefined, options as never) as never,
  }
}

${
  manifest.runtime === 'node'
    ? `export function createHttpClient(
  env: NodeJS.ProcessEnv = process.env,
  options: Pick<FetchHttpClientOptions, 'fetch' | 'headers'> = {},
): HttpClient {`
    : `export function createHttpClient(
  env: object,
  options: Pick<FetchHttpClientOptions, 'fetch' | 'headers'> = {},
): HttpClient {`
}
  const { httpBaseUrl, httpTimeoutMs } = getConfig(env)
  return createFetchHttpClient({ baseUrl: httpBaseUrl, timeoutMs: httpTimeoutMs, ...options })
}
`

export const httpClientFile = (
  runtime: Manifest['runtime'],
) => `import { createHttpClient } from '../adapters/fetch-http.adapter'
import type { HttpClient } from '../ports/http.port'

const clients = new WeakMap<object, HttpClient>()

export function getHttpClient(${
  runtime === 'node' ? 'env: NodeJS.ProcessEnv = process.env' : 'env: object'
}): HttpClient {
  const cached = clients.get(env)
  if (cached) return cached
  const client = createHttpClient(env)
  clients.set(env, client)
  return client
}
`

export const fetchHttpTestFile = () => `import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { HttpError } from '../ports/http.port'
import { createFetchHttpClient } from './fetch-http.adapter'

type Call = { url: string; init: RequestInit }

const fakeUpstream = (respond: (call: Call) => Response | Promise<Response>) => {
  const calls: Call[] = []
  const fetchStub: typeof fetch = async (input, init) => {
    const call = { url: String(input), init: init ?? {} }
    calls.push(call)
    return respond(call)
  }
  return { calls, fetchStub }
}

const failure = (promise: Promise<unknown>) => promise.catch((caught: unknown) => caught)

describe('fetch http client', () => {
  it('sends JSON and returns the parsed body', async () => {
    const { calls, fetchStub } = fakeUpstream(() => Response.json({ id: 1 }))
    const http = createFetchHttpClient({ baseUrl: 'https://api.test/v1', fetch: fetchStub })

    const user = await http.post('/users', { name: 'Ada' }, { query: { page: 2 } })

    expect(user).toEqual({ id: 1 })
    expect(calls[0]?.url).toBe('https://api.test/v1/users?page=2')
    expect(calls[0]?.init.method).toBe('POST')
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ name: 'Ada' })
  })

  it('types the result from a zod schema and rejects mismatches as invalid_body', async () => {
    const schema = z.object({ id: z.number() })
    const good = fakeUpstream(() => Response.json({ id: 1 }))
    const bad = fakeUpstream(() => Response.json({ id: 'one' }))

    const user = await createFetchHttpClient({ fetch: good.fetchStub }).get('https://x.test/u', {
      schema,
    })
    const error = await failure(
      createFetchHttpClient({ fetch: bad.fetchStub }).get('https://x.test/u', { schema }),
    )

    expect(user.id).toBe(1)
    expect(error).toBeInstanceOf(HttpError)
    expect(error).toMatchObject({ code: 'invalid_body' })
  })

  it('maps failures to typed errors with status, method and url', async () => {
    const down = fakeUpstream(() => new Response('oops', { status: 503 }))
    const broken = fetchStubThatThrows()

    const status = await failure(
      createFetchHttpClient({ fetch: down.fetchStub }).delete('https://x.test/a'),
    )
    const network = await failure(createFetchHttpClient({ fetch: broken }).get('https://x.test/a'))

    expect(status).toMatchObject({
      code: 'http_status',
      status: 503,
      method: 'DELETE',
      url: 'https://x.test/a',
    })
    expect(network).toMatchObject({ code: 'network', method: 'GET' })
  })

  it('times out and lets a call override the default', async () => {
    const hang: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
      })
    const http = createFetchHttpClient({ fetch: hang, timeoutMs: 1_000 })

    const error = await failure(http.get('https://x.test/slow', { timeoutMs: 10 }))

    expect(error).toMatchObject({ code: 'timeout' })
  })

  it('redacts auth headers in errors', async () => {
    const { fetchStub } = fakeUpstream(() => new Response('no', { status: 401 }))
    const http = createFetchHttpClient({
      fetch: fetchStub,
      headers: { authorization: 'Bearer secret' },
    })

    const error = await failure(http.get('https://x.test/a'))

    expect(JSON.stringify(error)).not.toContain('secret')
    expect(error).toMatchObject({ headers: { authorization: '[redacted]' } })
  })
})

function fetchStubThatThrows(): typeof fetch {
  return async () => {
    throw new TypeError('fetch failed')
  }
}
`

export const httpConfigSchema = () => `
    HTTP_BASE_URL: z.preprocess(blankToUndefined, z.url().optional()),
    HTTP_TIMEOUT_MS: z.preprocess(
      blankToUndefined,
      z.coerce.number().int().positive().default(${HTTP_DEFAULT_TIMEOUT_MS}),
    ),`

export const httpConfigMapping = () => `
    httpBaseUrl: env.HTTP_BASE_URL,
    httpTimeoutMs: env.HTTP_TIMEOUT_MS,`

export const httpProviderHints = () => [
  'http: import getHttpClient from src/shared/http/client (not the provider adapter) so swapping providers keeps your imports working',
  `http: optional config HTTP_BASE_URL (prefix for relative urls) and HTTP_TIMEOUT_MS (default ${HTTP_DEFAULT_TIMEOUT_MS}); pass { timeoutMs } per call to override`,
]

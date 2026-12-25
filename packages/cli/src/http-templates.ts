import type { Manifest } from './manifest.js'
import { eventKey, toPascalCase } from './render.js'
import { tracingAsyncHints } from './telemetry-async-templates.js'
import { tracesHttp } from './telemetry-http-templates.js'

export const HTTP_PORT_PATH = 'src/shared/ports/http.port.ts'
export const FETCH_HTTP_ADAPTER_PATH = 'src/shared/adapters/fetch-http.adapter.ts'
export const FETCH_HTTP_TEST_PATH = 'src/shared/adapters/fetch-http.adapter.test.ts'
export const HTTP_CLIENT_PATH = 'src/shared/http/client.ts'
export const HTTP_DEFAULT_TIMEOUT_MS = 10_000

const hasResilience = (manifest: Manifest) => Boolean(manifest.capabilities.resilience)

export const httpPort = (manifest: Manifest) => `import type { z } from 'zod'

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export type HttpQuery = Record<string, string | number | boolean | undefined>

${
  hasResilience(manifest)
    ? `export type HttpRetryOptions = {
  maxAttempts?: number
  baseDelayMs?: number
  maxDelayMs?: number
}

`
    : ''
}export type HttpRequestOptions<S extends z.ZodType | undefined = undefined> = {
  headers?: Record<string, string>
  query?: HttpQuery
  timeoutMs?: number
  signal?: AbortSignal
  schema?: S${hasResilience(manifest) ? '\n  retry?: boolean | HttpRetryOptions' : ''}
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

export type HttpErrorCode = 'timeout' | 'network' | 'http_status' | 'invalid_body'${hasResilience(manifest) ? " | 'circuit_open'" : ''}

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

export const fetchHttpAdapter = (manifest: Manifest) => {
  const resilient = hasResilience(manifest)
  const traced = tracesHttp(manifest)
  const call = traced ? 'request' : 'send'
  const clientKeys = `'fetch' | 'headers'${resilient ? " | 'retry' | 'breaker'" : ''}${traced ? " | 'telemetry'" : ''}`
  const clientOptions =
    resilient && traced
      ? `Pick<\n    FetchHttpClientOptions,\n    ${clientKeys}\n  >`
      : `Pick<FetchHttpClientOptions, ${clientKeys}>`
  return `import type { z } from 'zod'
import { getConfig } from '../../config'
import {
  type HttpClient,
  HttpError,
  type HttpMethod,
  type HttpQuery,
  type HttpRequestOptions,
} from '../ports/http.port'${
    resilient
      ? `
import {
  type CircuitBreakerOptions,
  CircuitOpenError,
  circuitBreaker,
  type RetryOptions,
  retry as withRetry,
} from '../resilience'`
      : ''
  }${
    traced
      ? `
import {
  type HttpTelemetry,
  injectTraceHeaders,
  recordHttpStatus,
  resolveHttpTelemetry,
  traceHttpCall,
} from '../telemetry/http'`
      : ''
  }

export const DEFAULT_TIMEOUT_MS = ${HTTP_DEFAULT_TIMEOUT_MS}

export type FetchHttpClientOptions = {
  baseUrl?: string
  timeoutMs?: number
  headers?: Record<string, string>
  fetch?: typeof fetch${traced ? '\n  telemetry?: HttpTelemetry' : ''}${
    resilient
      ? `
  retry?: false | RetryOptions
  breaker?: false | CircuitBreakerOptions`
      : ''
  }
}

const ABSOLUTE_URL = /^[a-z][a-z0-9+.-]*:\\/\\//i${
    resilient
      ? `
const IDEMPOTENT_METHODS: HttpMethod[] = ['GET', 'PUT', 'DELETE']

const isBreakerFailure = (error: unknown) =>
  error instanceof HttpError &&
  (error.code === 'network' ||
    error.code === 'timeout' ||
    (error.code === 'http_status' && (error.status ?? 0) >= 500))

const isRetryable = (error: unknown) =>
  isBreakerFailure(error) ||
  (error instanceof HttpError && error.code === 'http_status' && error.status === 429)`
      : ''
  }

export function createFetchHttpClient(options: FetchHttpClientOptions = {}): HttpClient {
  const {
    baseUrl,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    headers: defaultHeaders = {},
    fetch: fetchImpl = (input, init) => globalThis.fetch(input, init),${traced ? '\n    telemetry,' : ''}${
      resilient
        ? `
    retry: retryOption = {},
    breaker: breakerOption = {},`
        : ''
    }
  } = options

  // Default headers carry the client's credentials, so they only go to the base url's origin.
  const isForeign = (target: string) =>
    baseUrl !== undefined &&
    ABSOLUTE_URL.test(target) &&
    (!URL.canParse(target) || new URL(target).origin !== new URL(baseUrl).origin)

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

${
  resilient || traced
    ? `  const locate = (target: string, query: HttpQuery | undefined) => {
    try {
      return buildUrl(target, query)
    } catch {
      return target
    }
  }

`
    : ''
}  async function ${resilient ? 'attempt' : 'send'}(
    method: HttpMethod,
    target: string,
    body: unknown,
    requestOptions: HttpRequestOptions<z.ZodType> = {},
  ): Promise<unknown> {
    const headers = new Headers({ accept: 'application/json' })
    if (!isForeign(target)) {
      for (const [name, value] of Object.entries(defaultHeaders)) headers.set(name, value)
    }
    for (const [name, value] of Object.entries(requestOptions.headers ?? {})) {
      headers.set(name, value)
    }${traced ? '\n    injectTraceHeaders(headers)' : ''}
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
      const response = await fetchImpl(url, { method, headers, body: payload, signal })${traced ? '\n      recordHttpStatus(response.status)' : ''}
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

${
  resilient
    ? `  let lastFailure: unknown
  const guard =
    breakerOption === false
      ? undefined
      : circuitBreaker({
          isFailure: isBreakerFailure,
          isNeutral: () => true,
          ...breakerOption,
        })

  const retryPolicy = (
    method: HttpMethod,
    perCall: HttpRequestOptions<z.ZodType>['retry'],
  ): RetryOptions | undefined => {
    if (perCall === false) return undefined
    if (perCall === undefined) {
      return retryOption !== false && IDEMPOTENT_METHODS.includes(method) ? retryOption : undefined
    }
    return { ...(retryOption || {}), ...(perCall === true ? {} : perCall) }
  }

  async function send(
    method: HttpMethod,
    target: string,
    body: unknown,
    requestOptions: HttpRequestOptions<z.ZodType> = {},
  ): Promise<unknown> {
    const policy = retryPolicy(method, requestOptions.retry)
    const run = () => {
      const once = () => attempt(method, target, body, requestOptions)
      return policy
        ? withRetry(once, { ...policy, shouldRetry: isRetryable, signal: requestOptions.signal })
        : once()
    }
    if (!guard) return run()
    try {
      return await guard.execute(async () => {
        try {
          return await run()
        } catch (error) {
          if (isBreakerFailure(error)) lastFailure = error
          throw error
        }
      })
    } catch (error) {
      if (!(error instanceof CircuitOpenError)) throw error
      throw new HttpError('circuit_open', \`circuit open, retry in \${error.retryAfterMs}ms\`, {
        method,
        url: locate(target, requestOptions.query),
        cause: lastFailure ?? error,
      })
    }
  }

`
    : ''
}${
  traced
    ? `  const request: typeof send = (method, target, body, requestOptions) =>
    traceHttpCall(
      resolveHttpTelemetry(telemetry),
      method,
      locate(target, requestOptions?.query),
      () => send(method, target, body, requestOptions),
    )

`
    : ''
}  return {
    get: (url, options) => ${call}('GET', url, undefined, options as never) as never,
    post: (url, body, options) => ${call}('POST', url, body, options as never) as never,
    put: (url, body, options) => ${call}('PUT', url, body, options as never) as never,
    patch: (url, body, options) => ${call}('PATCH', url, body, options as never) as never,
    delete: (url, options) => ${call}('DELETE', url, undefined, options as never) as never,
  }
}

${
  manifest.runtime === 'node'
    ? `export function createHttpClient(
  env: NodeJS.ProcessEnv = process.env,
  options: ${clientOptions} = {},
): HttpClient {`
    : `export function createHttpClient(
  env: object,
  options: ${clientOptions} = {},
): HttpClient {`
}
  const { httpBaseUrl, httpTimeoutMs } = getConfig(env)
  return createFetchHttpClient({ baseUrl: httpBaseUrl, timeoutMs: httpTimeoutMs, ...options })
}
`
}

export type HttpClientEntry = Manifest['httpClients'][number]

export const httpClientsOf = (manifest: Manifest): HttpClientEntry[] => manifest.httpClients

export const MAX_HTTP_CLIENT_NAME = 24

const MAX_LINE = 100

const envPrefix = (name: string) => `HTTP_${name.toUpperCase().replaceAll('-', '_')}`
const configPrefix = (name: string) => `http${toPascalCase(name)}`

export const httpClientNames = (name: string) => {
  const pascal = toPascalCase(name)
  return {
    schema: `${pascal.charAt(0).toLowerCase()}${pascal.slice(1)}ExampleSchema`,
    type: `${pascal}Example`,
    call: `fetch${pascal}Example`,
  }
}

export const httpClientExamplePath = (name: string) => `src/http/${name}.client.ts`
export const httpClientExampleTestPath = (name: string) => `src/http/${name}.client.test.ts`

export const quote = (value: string) => `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`

const defaultUrlExpression = (baseUrl: string) => {
  const flat = `z.url().default(${quote(baseUrl)})`
  if (`      ${flat},`.length <= MAX_LINE) return { flat, wrapped: `      ${flat}` }
  const call = `        .default(${quote(baseUrl)})`
  const chained =
    `${call},`.length <= MAX_LINE
      ? call
      : `        .default(\n          ${quote(baseUrl)},\n        )`
  return { flat, wrapped: `      z\n        .url()\n${chained}` }
}

const preprocessLine = (key: string, expression: { flat: string; wrapped: string }) => {
  const single = `    ${key}: z.preprocess(blankToUndefined, ${expression.flat}),`
  if (single.length <= MAX_LINE) return single
  return `    ${key}: z.preprocess(\n      blankToUndefined,\n${expression.wrapped},\n    ),`
}

const plain = (flat: string) => ({ flat, wrapped: `      ${flat}` })

export const httpClientsConfigSchema = (clients: HttpClientEntry[]) =>
  `\n${clients
    .flatMap(({ name, baseUrl }) => [
      preprocessLine(`${envPrefix(name)}_BASE_URL`, defaultUrlExpression(baseUrl)),
      preprocessLine(`${envPrefix(name)}_TOKEN`, plain('z.string().min(1).optional()')),
    ])
    .join('\n')}`

export const httpClientsConfigMapping = (clients: HttpClientEntry[]) =>
  `\n${clients
    .flatMap(({ name }) => [
      `    ${configPrefix(name)}BaseUrl: env.${envPrefix(name)}_BASE_URL,`,
      `    ${configPrefix(name)}Token: env.${envPrefix(name)}_TOKEN,`,
    ])
    .join('\n')}`

export const httpClientsConfigRefine = (clients: HttpClientEntry[]) => {
  const keys = clients.map(({ name }) => quote(`${envPrefix(name)}_TOKEN`))
  const single = `    for (const key of [${keys.join(', ')}] as const) {`
  const loop =
    single.length <= MAX_LINE
      ? single
      : `    for (const key of [\n${keys.map((key) => `      ${key},`).join('\n')}\n    ] as const) {`
  return `
  .superRefine((env, ctx) => {
    if (env.APP_ENV !== 'production') return
${loop}
      if (!env[key])
        ctx.addIssue({ code: 'custom', path: [key], message: 'required in production' })
    }
  })`
}

const plainHttpClientFile = (
  runtime: Manifest['runtime'],
  traced: boolean,
) => `import { createHttpClient } from '../adapters/fetch-http.adapter'
import type { HttpClient } from '../ports/http.port'${traced ? "\nimport { getTelemetry } from '../telemetry/client'" : ''}

const clients = new WeakMap<object, HttpClient>()

export function getHttpClient(${
  runtime === 'node' ? 'env: NodeJS.ProcessEnv = process.env' : 'env: object'
}): HttpClient {
  const cached = clients.get(env)
  if (cached) return cached
  const client = createHttpClient(env${traced ? ', { telemetry: () => getTelemetry(env) }' : ''})
  clients.set(env, client)
  return client
}
`

export const httpClientFile = (
  runtime: Manifest['runtime'],
  clients: HttpClientEntry[] = [],
  traced = false,
) => {
  if (clients.length === 0) return plainHttpClientFile(runtime, traced)
  const entries = clients.map(
    ({
      name,
    }) => `  ${eventKey(name)}: (config: Config${traced ? ', telemetry: HttpTelemetry' : ''}) =>
    createFetchHttpClient({
      baseUrl: config.${configPrefix(name)}BaseUrl,
      timeoutMs: config.httpTimeoutMs,
      headers: authorization(config.${configPrefix(name)}Token),${traced ? '\n      telemetry,' : ''}
    }),
`,
  )
  return `import { type Config, getConfig } from '../../config'
import { createFetchHttpClient, createHttpClient } from '../adapters/fetch-http.adapter'
import type { HttpClient } from '../ports/http.port'${traced ? "\nimport { getTelemetry } from '../telemetry/client'\nimport type { HttpTelemetry } from '../telemetry/http'" : ''}

const authorization = (token: string | undefined): Record<string, string> =>
  token ? { authorization: \`Bearer \${token}\` } : {}

const namedClients = {
${entries.join('')}}${
    traced
      ? ' satisfies Record<string, (config: Config, telemetry: HttpTelemetry) => HttpClient>'
      : ' satisfies Record<string, (config: Config) => HttpClient>'
  }

export type NamedHttpClient = keyof typeof namedClients

const clients = new WeakMap<object, Map<string, HttpClient>>()

${
  runtime === 'node'
    ? `export function getHttpClient(
  env: NodeJS.ProcessEnv = process.env,
  name?: NamedHttpClient,
): HttpClient {`
    : 'export function getHttpClient(env: object, name?: NamedHttpClient): HttpClient {'
}
  const perEnv = clients.get(env) ?? new Map<string, HttpClient>()
  clients.set(env, perEnv)
  const key = name ?? ''
  const cached = perEnv.get(key)
  if (cached) return cached
${
  traced
    ? `  const telemetry = () => getTelemetry(env)
  const client = name
    ? namedClients[name](getConfig(env), telemetry)
    : createHttpClient(env, { telemetry })`
    : '  const client = name ? namedClients[name](getConfig(env)) : createHttpClient(env)'
}
  perEnv.set(key, client)
  return client
}
`
}

export const httpClientExampleFile = (name: string) => {
  const { schema, type, call } = httpClientNames(name)
  return `import { z } from 'zod'
import { getHttpClient } from '../shared/http/client'

type Env = Parameters<typeof getHttpClient>[0]

export const ${schema} = z.object({ ok: z.boolean() })

export type ${type} = z.infer<typeof ${schema}>

export function ${call}(env: Env) {
  const http = getHttpClient(env, ${quote(name)})
  return http.get('/', { schema: ${schema} })
}
`
}

export const httpClientExampleTestFile = (name: string) => {
  const { call } = httpClientNames(name)
  const prefix = envPrefix(name)
  return `import { afterEach, describe, expect, it, vi } from 'vitest'
import { ${call} } from './${name}.client'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe(${quote(`${name} http client`)}, () => {
  it('calls the configured base url with the token and parses the response', async () => {
    const upstream = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      Response.json({ ok: true }),
    )
    vi.stubGlobal('fetch', upstream)

    const result = await ${call}({
      ${prefix}_BASE_URL: 'https://upstream.test',
      ${prefix}_TOKEN: 'token',
    })

    const [url, init] = upstream.mock.calls[0] ?? []
    expect(result).toEqual({ ok: true })
    expect(String(url)).toBe('https://upstream.test/')
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer token')
  })
})
`
}

export const httpClientExampleFiles = (name: string): Record<string, string> => ({
  [httpClientExamplePath(name)]: httpClientExampleFile(name),
  [httpClientExampleTestPath(name)]: httpClientExampleTestFile(name),
})

export const fetchHttpTestFile = (
  manifest: Manifest,
) => `import { describe, expect, it } from 'vitest'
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
  })${
    hasResilience(manifest)
      ? `

  it('retries idempotent calls on 5xx, never POST unless asked', async () => {
    let reads = 0
    const { calls, fetchStub } = fakeUpstream(({ init }) =>
      init.method === 'GET' && ++reads >= 3
        ? Response.json({ ok: true })
        : new Response('busy', { status: 503 }),
    )
    const http = createFetchHttpClient({
      fetch: fetchStub,
      retry: { baseDelayMs: 1, maxDelayMs: 2 },
      breaker: false,
    })

    const read = await http.get('https://x.test/a')
    const write = await failure(http.post('https://x.test/a', {}))

    expect(read).toEqual({ ok: true })
    expect(calls.filter((call) => call.init.method === 'GET')).toHaveLength(3)
    expect(write).toMatchObject({ code: 'http_status', status: 503 })
    expect(calls.filter((call) => call.init.method === 'POST')).toHaveLength(1)
  })

  it('opens the circuit after repeated failures', async () => {
    const { calls, fetchStub } = fakeUpstream(() => new Response('down', { status: 500 }))
    const http = createFetchHttpClient({
      fetch: fetchStub,
      retry: false,
      breaker: { failureThreshold: 2, coolDownMs: 60_000 },
    })

    await failure(http.get('https://x.test/a'))
    await failure(http.get('https://x.test/a'))
    const open = await failure(http.get('https://x.test/a'))

    expect(open).toMatchObject({ code: 'circuit_open' })
    expect(calls).toHaveLength(2)
  })`
      : ''
  }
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

export const httpProviderHints = (_packageManager: string, manifest: Manifest) => [
  'http: import getHttpClient from src/shared/http/client (not the provider adapter) so swapping providers keeps your imports working',
  ...tracingAsyncHints(manifest),
  `http: optional config HTTP_BASE_URL (prefix for relative urls) and HTTP_TIMEOUT_MS (default ${HTTP_DEFAULT_TIMEOUT_MS}); pass { timeoutMs } per call to override`,
  ...(hasResilience(manifest)
    ? [
        'http: resilience installed, so clients retry GET, PUT and DELETE on network errors, timeouts, 429 and 5xx (honours Retry-After) and keep one circuit breaker per client (the default client shares it across every host it calls, named clients get one each). Pass { retry: true } per call to retry POST or PATCH, { retry: false } to opt out. Breaker state is per process or isolate, not shared',
      ]
    : []),
]

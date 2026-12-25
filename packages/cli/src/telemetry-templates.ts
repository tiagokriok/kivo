import type { Manifest } from './manifest.js'
import { tracesAsyncWork, tracingAsyncHints } from './telemetry-async-templates.js'

export const TELEMETRY_PORT_PATH = 'src/shared/ports/telemetry.port.ts'
export const OTEL_TELEMETRY_ADAPTER_PATH = 'src/shared/adapters/otel-telemetry.adapter.ts'
export const OTEL_TELEMETRY_TEST_PATH = 'src/shared/adapters/otel-telemetry.adapter.test.ts'
export const TELEMETRY_MIDDLEWARE_PATH = 'src/shared/middleware/telemetry.middleware.ts'
export const TELEMETRY_CLIENT_PATH = 'src/shared/telemetry/client.ts'

export const telemetryPort = () => `import type { Tracer } from '@opentelemetry/api'

export type Telemetry = {
  readonly enabled: boolean
  readonly tracer: Tracer
  flush(): Promise<void>
  shutdown(): Promise<void>
}
`

export const otelTelemetryAdapter = () => `import { trace } from '@opentelemetry/api'
import { type ExportResult, ExportResultCode } from '@opentelemetry/core'
import { JsonTraceSerializer } from '@opentelemetry/otlp-transformer'
import { resourceFromAttributes } from '@opentelemetry/resources'
import {
  BatchSpanProcessor,
  ParentBasedSampler,
  type ReadableSpan,
  type SpanExporter,
  TraceIdRatioBasedSampler,
  TracerProvider,
} from '@opentelemetry/sdk-trace'
import type { Telemetry } from '../ports/telemetry.port'

const EXPORT_TIMEOUT_MS = 10_000

export type TelemetryConfig = {
  endpoint: string | undefined
  headers: Record<string, string>
  serviceName: string
  samplingRatio: number
}

export type OtlpExporterOptions = {
  url: string
  headers: Record<string, string>
  fetch?: typeof fetch
  timeoutMs?: number
}

export type TelemetryOptions = {
  exporter?: SpanExporter
  fetch?: typeof fetch
  scheduledDelayMillis?: number
}

export const tracesUrl = (endpoint: string) => \`\${endpoint.replace(/\\/+$/, '')}/v1/traces\`

export function createOtlpExporter(options: OtlpExporterOptions): SpanExporter {
  const { url, headers, fetch: request = (...args) => fetch(...args), timeoutMs } = options
  return {
    export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void) {
      const payload = JsonTraceSerializer.serializeRequest(spans)
      if (!payload) {
        resultCallback({ code: ExportResultCode.FAILED, error: new Error('empty OTLP payload') })
        return
      }
      request(url, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: new TextDecoder().decode(payload),
        signal: AbortSignal.timeout(timeoutMs ?? EXPORT_TIMEOUT_MS),
      }).then(
        async (response) => {
          await response.body?.cancel().catch(() => undefined)
          resultCallback(
            response.ok
              ? { code: ExportResultCode.SUCCESS }
              : {
                  code: ExportResultCode.FAILED,
                  error: new Error(\`OTLP export failed with status \${response.status}\`),
                },
          )
        },
        () => {
          resultCallback({ code: ExportResultCode.FAILED, error: new Error('OTLP export failed') })
        },
      )
    },
    shutdown: async () => {},
  }
}

const disabled: Telemetry = {
  enabled: false,
  get tracer() {
    return trace.getTracer('kivo')
  },
  flush: async () => {},
  shutdown: async () => {},
}

export function createTelemetry(
  config: TelemetryConfig,
  options: TelemetryOptions = {},
): Telemetry {
  const { endpoint, headers, serviceName, samplingRatio } = config
  if (!endpoint && !options.exporter) return disabled
  const exporter =
    options.exporter ??
    createOtlpExporter({ url: tracesUrl(endpoint ?? ''), headers, fetch: options.fetch })
  const provider = new TracerProvider({
    resource: resourceFromAttributes({ 'service.name': serviceName }),
    sampler: new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(samplingRatio) }),
    spanProcessors: [
      new BatchSpanProcessor({
        exporter,
        scheduledDelayMillis: options.scheduledDelayMillis,
        exportTimeoutMillis: EXPORT_TIMEOUT_MS,
      }),
    ],
  })
  return {
    enabled: true,
    tracer: provider.getTracer('kivo'),
    flush: () => provider.forceFlush().catch(() => undefined),
    shutdown: () => provider.shutdown().catch(() => undefined),
  }
}
`

export const telemetryMiddleware = (manifest: Manifest) => {
  const node = manifest.runtime === 'node'
  const traced = tracesAsyncWork(manifest)
  return `import { ${traced ? '' : 'context, '}SpanKind, SpanStatusCode, trace } from '@opentelemetry/api'
import { W3CTraceContextPropagator } from '@opentelemetry/core'
import type { MiddlewareHandler } from 'hono'
import { routePath } from 'hono/route'
import type { AppEnv } from '../../env'
import type { Telemetry } from '../ports/telemetry.port'
import { getTelemetry } from '../telemetry/client'${traced ? "\nimport { activeContext, runInContext } from '../telemetry/tracing'" : ''}

const KNOWN_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])
const propagator = new W3CTraceContextPropagator()

const headerGetter = {
  keys: (headers: Headers) => [...headers.keys()],
  get: (headers: Headers, key: string) => headers.get(key) ?? undefined,
}

export type TelemetryMiddlewareOptions = { telemetry?: Telemetry }

export function requestTelemetry(
  options: TelemetryMiddlewareOptions = {},
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const telemetry = options.telemetry ?? getTelemetry(${node ? '' : 'c.env'})
    if (!telemetry.enabled) return next()
    const method = KNOWN_METHODS.has(c.req.method) ? c.req.method : '_OTHER'
    const parent = propagator.extract(${traced ? 'activeContext()' : 'context.active()'}, c.req.raw.headers, headerGetter)
    const span = telemetry.tracer.startSpan(
      method,
      { kind: SpanKind.SERVER, attributes: { 'http.request.method': method } },
      parent,
    )
    const spanContext = trace.setSpan(parent, span)
    c.set('otelContext', spanContext)
    try {
      await ${traced ? 'runInContext' : 'context.with'}(spanContext, next)
    } catch (error) {
      span.setAttribute('error.type', error instanceof Error ? error.name : 'Error')
      span.setStatus({ code: SpanStatusCode.ERROR })
      throw error
    } finally {
      const status = c.res.status
      const route = routePath(c, -1)
      const matched = !(status === 404 && route.endsWith('*'))
      if (matched) {
        span.setAttribute('http.route', route)
        span.updateName(\`\${method} \${route}\`)
      }
      span.setAttribute('http.response.status_code', status)
      if (c.error) span.setAttribute('error.type', c.error.name)
      if (c.error || status >= 500) span.setStatus({ code: SpanStatusCode.ERROR })
      span.end()
    }
  }
}
`
}

export const telemetryClientFile = (manifest: Manifest) => {
  const file = telemetryClientBase(manifest.runtime)
  return tracesAsyncWork(manifest)
    ? file.replace(
        "import type { Telemetry } from '../ports/telemetry.port'\n",
        "import type { Telemetry } from '../ports/telemetry.port'\n\nexport { activeContext } from './tracing'\n",
      )
    : file
}

const telemetryClientBase = (runtime: Manifest['runtime']) =>
  runtime === 'node'
    ? `import { getConfig } from '../../config'
import { createTelemetry } from '../adapters/otel-telemetry.adapter'
import type { Telemetry } from '../ports/telemetry.port'

const telemetries = new WeakMap<object, Telemetry>()

export function getTelemetry(env: NodeJS.ProcessEnv = process.env): Telemetry {
  const cached = telemetries.get(env)
  if (cached) return cached
  const config = getConfig(env)
  const telemetry = createTelemetry({
    endpoint: config.otelEndpoint,
    headers: config.otelHeaders,
    serviceName: config.otelServiceName,
    samplingRatio: config.otelSamplingRatio,
  })
  telemetries.set(env, telemetry)
  return telemetry
}

export function startTelemetry(env: NodeJS.ProcessEnv = process.env): () => Promise<void> {
  const telemetry = getTelemetry(env)
  let stopped: Promise<void> | undefined
  const stop = () => {
    stopped ??= telemetry.shutdown()
    return stopped
  }
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    // Stays registered while flushing, so a repeated signal does not kill the process first.
    const onSignal = () => {
      void stop().then(() => {
        process.off(signal, onSignal)
        // Not process.kill: the kernel ignores a re-raised signal for PID 1, the usual container case.
        if (process.listenerCount(signal) === 0) process.exit(signal === 'SIGTERM' ? 143 : 130)
      })
    }
    process.on(signal, onSignal)
  }
  return stop
}
`
    : `import { getConfig } from '../../config'
import { createTelemetry } from '../adapters/otel-telemetry.adapter'
import type { Telemetry } from '../ports/telemetry.port'

const telemetries = new WeakMap<object, Telemetry>()

export function getTelemetry(env: object = {}): Telemetry {
  const cached = telemetries.get(env)
  if (cached) return cached
  const config = getConfig(env)
  const telemetry = createTelemetry({
    endpoint: config.otelEndpoint,
    headers: config.otelHeaders,
    serviceName: config.otelServiceName,
    samplingRatio: config.otelSamplingRatio,
  })
  telemetries.set(env, telemetry)
  return telemetry
}

const FLUSHED_HANDLERS = ['fetch', 'queue', 'scheduled'] as const

function flush(env: CloudflareBindings, ctx: ExecutionContext) {
  try {
    const telemetry = getTelemetry(env)
    if (telemetry.enabled) ctx.waitUntil(telemetry.flush())
  } catch {
    return
  }
}

export function withTelemetry<T extends ExportedHandler<CloudflareBindings>>(handlers: T): T {
  const wrapped: Record<string, unknown> = Object.fromEntries(Object.entries(handlers))
  for (const name of FLUSHED_HANDLERS) {
    const handler = handlers[name]
    if (typeof handler !== 'function') continue
    wrapped[name] = async (event: unknown, env: CloudflareBindings, ctx: ExecutionContext) => {
      try {
        return await Reflect.apply(handler, handlers, [event, env, ctx])
      } finally {
        flush(env, ctx)
      }
    }
  }
  return wrapped as T
}
`

export const telemetryConfigSchema = () => `
    OTEL_EXPORTER_OTLP_ENDPOINT: z.preprocess(
      blankToUndefined,
      z.url({ protocol: /^https?$/ }).optional(),
    ),
    OTEL_EXPORTER_OTLP_HEADERS: z.preprocess(
      blankToUndefined,
      z
        .string()
        .transform((value, ctx) => {
          const headers: Record<string, string> = {}
          for (const pair of value.split(',').filter((entry) => entry.trim() !== '')) {
            const separator = pair.indexOf('=')
            const name = pair.slice(0, separator).trim()
            let content: string | undefined
            try {
              content = decodeURIComponent(pair.slice(separator + 1).trim())
            } catch {
              content = undefined
            }
            if (
              separator < 1 ||
              !/^[\\w!#$%&'*+.^\`|~-]+$/.test(name) ||
              content === undefined ||
              /[\\r\\n]/.test(content)
            ) {
              ctx.addIssue({ code: 'custom', message: 'expected comma separated name=value pairs' })
              return z.NEVER
            }
            headers[name.toLowerCase()] = content
          }
          return headers
        })
        .optional(),
    ),
    OTEL_SERVICE_NAME: z.preprocess(blankToUndefined, z.string().min(1).default('kivo-app')),
    OTEL_TRACES_SAMPLER_ARG: z.preprocess(
      blankToUndefined,
      z.coerce.number().min(0).max(1).default(1),
    ),`

export const telemetryConfigRefine = () => `
  .superRefine((env, ctx) => {
    if (env.APP_ENV === 'production' && !env.OTEL_EXPORTER_OTLP_ENDPOINT) {
      ctx.addIssue({
        code: 'custom',
        path: ['OTEL_EXPORTER_OTLP_ENDPOINT'],
        message: 'required in production',
      })
    }
  })`

export const telemetryConfigMapping = () => `
    otelEndpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT,
    otelHeaders: env.OTEL_EXPORTER_OTLP_HEADERS ?? {},
    otelServiceName: env.OTEL_SERVICE_NAME,
    otelSamplingRatio: env.OTEL_TRACES_SAMPLER_ARG,`

export const telemetryProviderHints = (_packageManager: string, manifest: Manifest) => [
  ...tracingAsyncHints(manifest),
  'telemetry: OTEL_EXPORTER_OTLP_ENDPOINT (OTLP/HTTP base URL, required with APP_ENV=production, no-op without it elsewhere), OTEL_EXPORTER_OTLP_HEADERS (name=value pairs, a secret), OTEL_SERVICE_NAME and OTEL_TRACES_SAMPLER_ARG (ratio from 0 to 1, default 1)',
  manifest.runtime === 'node'
    ? 'telemetry: src/index.ts calls startTelemetry() before serve() so a misconfigured production boot fails fast and SIGTERM flushes pending spans'
    : 'telemetry: set OTEL_EXPORTER_OTLP_HEADERS with wrangler secret put. Spans are exported with ctx.waitUntil after each fetch, queue and scheduled invocation',
]

export const otelTelemetryTestFile = () => `import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { getConfig } from '../../config'
import type { AppEnv } from '../../env'
import { requestTelemetry } from '../middleware/telemetry.middleware'
import { createTelemetry, type TelemetryConfig } from './otel-telemetry.adapter'

const config: TelemetryConfig = {
  endpoint: 'https://otel.example.com/',
  headers: { authorization: 'Bearer collector-secret' },
  serviceName: 'test-api',
  samplingRatio: 1,
}

type OtlpSpan = {
  name: string
  traceId: string
  spanId: string
  parentSpanId?: string
  status?: { code?: number }
  attributes: { key: string; value: Record<string, unknown> }[]
}

function collector() {
  const requests: { url: string; headers: Headers; body: string }[] = []
  const fetchStub: typeof fetch = async (input, init) => {
    requests.push({
      url: String(input),
      headers: new Headers(init?.headers),
      body: String(init?.body),
    })
    return new Response('{}')
  }
  const spans = (): OtlpSpan[] =>
    requests.flatMap((request) =>
      JSON.parse(request.body).resourceSpans.flatMap(
        (resource: { scopeSpans: { spans: OtlpSpan[] }[] }) =>
          resource.scopeSpans.flatMap((scope) => scope.spans),
      ),
    )
  return { requests, fetchStub, spans }
}

const attribute = (span: OtlpSpan, key: string) =>
  Object.values(span.attributes.find((entry) => entry.key === key)?.value ?? {})[0]

function setup(overrides: Partial<TelemetryConfig> = {}) {
  const sink = collector()
  const telemetry = createTelemetry({ ...config, ...overrides }, { fetch: sink.fetchStub })
  const app = new Hono<AppEnv>()
  app.use(requestTelemetry({ telemetry }))
  app.get('/users/:id', (c) => c.json({ id: c.req.param('id') }))
  app.post('/login', (c) => c.json({ ok: true }))
  app.get('/boom', () => {
    throw new Error('db password=hunter2')
  })
  return { ...sink, telemetry, app }
}

describe('otel telemetry', () => {
  it('exports one server span per request with route, method and status', async () => {
    const { app, telemetry, requests, spans } = setup()

    const response = await app.request('/users/42')
    await telemetry.flush()

    expect(response.status).toBe(200)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.url).toBe('https://otel.example.com/v1/traces')
    expect(requests[0]?.headers.get('authorization')).toBe('Bearer collector-secret')
    expect(requests[0]?.body).toContain('test-api')
    expect(spans()).toHaveLength(1)
    const [span] = spans()
    expect(span?.name).toBe('GET /users/:id')
    expect(attribute(span as OtlpSpan, 'http.request.method')).toBe('GET')
    expect(attribute(span as OtlpSpan, 'http.route')).toBe('/users/:id')
    expect(attribute(span as OtlpSpan, 'http.response.status_code')).toBe(200)
  })

  it('keeps bodies, query strings and auth headers out of the exported payload', async () => {
    const { app, telemetry, requests } = setup()

    await app.request('/login?token=query-secret', {
      method: 'POST',
      headers: {
        authorization: 'Bearer request-secret',
        cookie: 'session=cookie-secret',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ password: 'body-secret' }),
    })
    await telemetry.flush()

    const payload = requests.map((request) => request.body).join('')
    expect(payload).toContain('POST /login')
    for (const secret of ['query-secret', 'request-secret', 'cookie-secret', 'body-secret']) {
      expect(payload).not.toContain(secret)
    }
    expect(payload).not.toContain('collector-secret')
  })

  it('marks failures as errors without leaking the error message', async () => {
    const { app, telemetry, requests, spans } = setup()

    const response = await app.request('/boom')
    await telemetry.flush()

    expect(response.status).toBe(500)
    const [span] = spans()
    expect(span?.status?.code).toBe(2)
    expect(attribute(span as OtlpSpan, 'error.type')).toBe('Error')
    expect(attribute(span as OtlpSpan, 'http.response.status_code')).toBe(500)
    expect(requests.map((request) => request.body).join('')).not.toContain('hunter2')
  })

  it('does not mark client errors as failed spans', async () => {
    const { app, telemetry, spans } = setup()

    await app.request('/missing')
    await telemetry.flush()

    const [span] = spans()
    expect(span?.name).toBe('GET')
    expect(attribute(span as OtlpSpan, 'http.route')).toBeUndefined()
    expect(attribute(span as OtlpSpan, 'http.response.status_code')).toBe(404)
    expect(span?.status?.code ?? 0).not.toBe(2)
  })

  it('records requests rejected by later middleware', async () => {
    const sink = collector()
    const telemetry = createTelemetry(config, { fetch: sink.fetchStub })
    const app = new Hono<AppEnv>()
    app.use(requestTelemetry({ telemetry }))
    app.use(async (c, next) => {
      if (!c.req.header('x-api-key')) return c.text('unauthorized', 401)
      await next()
    })

    const response = await app.request('/private')
    await telemetry.flush()

    expect(response.status).toBe(401)
    expect(attribute(sink.spans()[0] as OtlpSpan, 'http.response.status_code')).toBe(401)
  })

  it('exposes the request context so child spans attach to the request span', async () => {
    const sink = collector()
    const telemetry = createTelemetry(config, { fetch: sink.fetchStub })
    const app = new Hono<AppEnv>()
    app.use(requestTelemetry({ telemetry }))
    app.get('/work', (c) => {
      telemetry.tracer.startSpan('child', {}, c.get('otelContext')).end()
      return c.text('ok')
    })

    await app.request('/work')
    await telemetry.flush()

    const child = sink.spans().find((span) => span.name === 'child')
    const request = sink.spans().find((span) => span.name === 'GET /work')
    expect(child?.parentSpanId).toBe(request?.spanId)
    expect(child?.traceId).toBe(request?.traceId)
  })

  it('collapses unknown methods into one span name', async () => {
    const { app, telemetry, spans } = setup()

    await app.request('/users/1', { method: 'PURGE' })
    await telemetry.flush()

    expect(spans()[0]?.name.startsWith('_OTHER')).toBe(true)
  })

  it('continues a sampled incoming trace', async () => {
    const { app, telemetry, spans } = setup({ samplingRatio: 0 })
    const traceId = '4bf92f3577b34da6a3ce929d0e0e4736'

    await app.request('/users/1', {
      headers: { traceparent: \`00-\${traceId}-00f067aa0ba902b7-01\` },
    })
    await telemetry.flush()

    expect(spans()[0]?.traceId).toBe(traceId)
    expect(spans()[0]?.parentSpanId).toBe('00f067aa0ba902b7')
  })

  it('exports nothing at sampling ratio 0', async () => {
    const { app, telemetry, requests } = setup({ samplingRatio: 0 })

    await app.request('/users/1')
    await telemetry.flush()

    expect(requests).toHaveLength(0)
  })

  it('is a no-op without an endpoint', async () => {
    const { app, telemetry, requests } = setup({ endpoint: undefined })

    const response = await app.request('/users/1')
    await telemetry.flush()

    expect(telemetry.enabled).toBe(false)
    expect(response.status).toBe(200)
    expect(requests).toHaveLength(0)
  })

  it('still completes the export when the response body cannot be cancelled', async () => {
    const body = new ReadableStream({
      cancel() {
        throw new Error('cancel failed')
      },
    })
    const telemetry = createTelemetry(config, { fetch: async () => new Response(body) })
    const app = new Hono<AppEnv>()
    app.use(requestTelemetry({ telemetry }))
    app.get('/', (c) => c.text('ok'))

    await app.request('/')

    await expect(telemetry.flush()).resolves.toBeUndefined()
  })

  it('survives a collector that is down', async () => {
    const telemetry = createTelemetry(config, {
      fetch: async () => {
        throw new Error('connect ECONNREFUSED')
      },
    })
    const app = new Hono<AppEnv>()
    app.use(requestTelemetry({ telemetry }))
    app.get('/', (c) => c.text('ok'))

    const response = await app.request('/')

    await expect(telemetry.flush()).resolves.toBeUndefined()
    expect(response.status).toBe(200)
  })
})

describe('otel config', () => {
  it('requires the endpoint in production only', () => {
    expect(() => getConfig({ APP_ENV: 'production' })).toThrow('OTEL_EXPORTER_OTLP_ENDPOINT')
    expect(getConfig({}).otelEndpoint).toBeUndefined()
  })

  it('reads the standard OpenTelemetry names', () => {
    const parsed = getConfig({
      OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example.com',
      OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer%20abc, x-team=a',
      OTEL_SERVICE_NAME: 'billing',
      OTEL_TRACES_SAMPLER_ARG: '0.25',
    })

    expect(parsed.otelEndpoint).toBe('https://otel.example.com')
    expect(parsed.otelHeaders).toEqual({ authorization: 'Bearer abc', 'x-team': 'a' })
    expect(parsed.otelServiceName).toBe('billing')
    expect(parsed.otelSamplingRatio).toBe(0.25)
  })

  it('defaults to a full sample and treats blanks as unset', () => {
    const parsed = getConfig({
      OTEL_EXPORTER_OTLP_ENDPOINT: ' ',
      OTEL_EXPORTER_OTLP_HEADERS: '',
      OTEL_TRACES_SAMPLER_ARG: '',
    })

    expect(parsed.otelEndpoint).toBeUndefined()
    expect(parsed.otelHeaders).toEqual({})
    expect(parsed.otelSamplingRatio).toBe(1)
  })

  it.each([
    { OTEL_EXPORTER_OTLP_ENDPOINT: 'not a url' },
    { OTEL_EXPORTER_OTLP_ENDPOINT: 'ftp://otel.example.com' },
    { OTEL_TRACES_SAMPLER_ARG: '1.5' },
    { OTEL_TRACES_SAMPLER_ARG: '-1' },
  ])('rejects invalid values %j', (env) => {
    expect(() => getConfig(env)).toThrow('Invalid environment')
  })

  it.each(['no-equals-sign', '=missing-name', 'bad name=value', 'name=%E0%A4%A'])(
    'rejects malformed headers without echoing them: %s',
    (headers) => {
      const attempt = () => getConfig({ OTEL_EXPORTER_OTLP_HEADERS: headers })

      expect(attempt).toThrow('OTEL_EXPORTER_OTLP_HEADERS')
      expect(attempt).not.toThrow(headers)
    },
  )
})
`

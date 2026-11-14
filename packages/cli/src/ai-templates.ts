import type { Manifest } from './manifest.js'
import { aiTracingHint, tracesAi } from './telemetry-ai-templates.js'
import { tracingAsyncHints } from './telemetry-async-templates.js'

export const AI_PORT_PATH = 'src/shared/ports/language-model.port.ts'
export const ANTHROPIC_AI_ADAPTER_PATH = 'src/shared/adapters/anthropic-language-model.adapter.ts'
export const ANTHROPIC_AI_TEST_PATH = 'src/shared/adapters/anthropic-language-model.adapter.test.ts'
export const AI_CLIENT_PATH = 'src/shared/ai/client.ts'
export const AI_RETRY_PATH = 'src/shared/ai/retry.ts'
export const AI_SSE_PATH = 'src/shared/ai/sse.ts'
export const AI_FAKE_PATH = 'src/shared/ai/fake-model.ts'
export const AI_DEFAULT_MODEL = 'claude-opus-5-5'

export const hasResilience = (manifest: Manifest) => Boolean(manifest.capabilities.resilience)

export const aiResilienceHint =
  'ai: resilience installed, so getLanguageModel retries rate_limited and overloaded errors (3 attempts, backoff, honours retry-after, a wait above 10s is not taken) on generateText, generateObject and streamText. Other errors fail fast. A stream is retried only until its first token, never after. Wrap your own model with withAiRetry from src/shared/ai/retry to change the policy'

export const aiProviderHints = (_packageManager?: string, manifest?: Manifest) => [
  'ai: import getLanguageModel from src/shared/ai/client (not the provider adapter) so swapping providers keeps your imports working',
  'ai: set ANTHROPIC_API_KEY (required in production); AI_MODEL, AI_TIMEOUT_MS and AI_MAX_TOKENS are optional',
  'ai: AI_MODEL / AI_MAX_TOKENS defaults differ per provider; update or unset them if you swapped providers',
  'ai: test use cases with createFakeLanguageModel from src/shared/ai/fake-model, stream to clients with streamTextSse from src/shared/ai/sse',
  ...(manifest && hasResilience(manifest) ? [aiResilienceHint] : []),
  ...(manifest && tracesAi(manifest) ? [aiTracingHint, ...tracingAsyncHints(manifest)] : []),
]

export const modelStatement = (resilient: boolean, traced: boolean, provider: string) => {
  const base = traced
    ? `traceLanguageModel(createLanguageModel(env), {
      provider: '${provider}',
      model: getConfig(env).aiModel,
      telemetry: () => getTelemetry(env),
    })`
    : 'createLanguageModel(env)'
  if (!resilient) return `  const model = ${traced ? base.replace(/\n {2}/g, '\n') : base}`
  return `  const model = withAiRetry(${traced ? `\n    ${base}` : base}${traced ? ',\n  ' : ''})`
}

export const aiClientFile = (
  runtime: Manifest['runtime'],
  resilient = false,
  traced = false,
) => `${traced ? "import { getConfig } from '../../config'\n" : ''}import { createLanguageModel } from '../adapters/anthropic-language-model.adapter'
import type { LanguageModel } from '../ports/language-model.port'${
  traced
    ? `
import { traceLanguageModel } from '../telemetry/ai'
import { getTelemetry } from '../telemetry/client'`
    : ''
}${
  resilient
    ? `
import { withAiRetry } from './retry'`
    : ''
}

const models = new WeakMap<object, LanguageModel>()

export function getLanguageModel(${
  runtime === 'node' ? 'env: NodeJS.ProcessEnv = process.env' : 'env: object'
}): LanguageModel {
  const cached = models.get(env)
  if (cached) return cached
${modelStatement(resilient, traced, 'anthropic')}
  models.set(env, model)
  return model
}
`

export const aiRetryFile =
  () => `import { AiError, type AiRequest, type LanguageModel } from '../ports/language-model.port'
import { type RetryOptions, retry } from '../resilience'

const isRetryable = (error: unknown) =>
  error instanceof AiError && (error.code === 'rate_limited' || error.code === 'overloaded')

export function withAiRetry(
  model: LanguageModel,
  options: Omit<RetryOptions, 'shouldRetry'> = {},
): LanguageModel {
  const attempt = async <T>(request: AiRequest, call: () => Promise<T>) => {
    try {
      return await retry(call, {
        ...options,
        shouldRetry: isRetryable,
        ...(request.signal ? { signal: request.signal } : {}),
      })
    } catch (error) {
      if (request.signal?.aborted && !(error instanceof AiError)) {
        throw new AiError('aborted', 'model request aborted', { cause: error })
      }
      throw error
    }
  }

  return {
    generateText: (request) => attempt(request, () => model.generateText(request)),
    generateObject: (schema, request) =>
      attempt(request, () => model.generateObject(schema, request)),
    async *streamText(request) {
      const { iterator, first } = await attempt(request, async () => {
        const iterator = model.streamText(request)[Symbol.asyncIterator]()
        return { iterator, first: await iterator.next() }
      })
      try {
        if (first.done) return
        yield first.value
        while (true) {
          const next = await iterator.next()
          if (next.done) return
          yield next.value
        }
      } finally {
        await iterator.return?.()
      }
    },
  }
}
`

export const aiPort = () => `import type { z } from 'zod'

export type AiMessage = { role: 'user' | 'assistant'; content: string }

export type AiRequest = {
  system?: string
  messages: AiMessage[]
  model?: string
  maxTokens?: number
  timeoutMs?: number
  signal?: AbortSignal
}

export type AiFinishReason = 'stop' | 'length' | 'refusal' | 'other'

export type AiUsage = { inputTokens: number; outputTokens: number }

export type TextResult = { text: string; finishReason: AiFinishReason; usage: AiUsage }

export type ObjectResult<T> = { object: T; finishReason: AiFinishReason; usage: AiUsage }

export type LanguageModel = {
  generateText(request: AiRequest): Promise<TextResult>
  generateObject<S extends z.ZodType>(
    schema: S,
    request: AiRequest,
  ): Promise<ObjectResult<z.output<S>>>
  streamText(request: AiRequest): AsyncIterable<string>
}

export type AiErrorCode =
  | 'auth'
  | 'rate_limited'
  | 'overloaded'
  | 'invalid_output'
  | 'timeout'
  | 'aborted'
  | 'provider'

export type AiErrorDetails = {
  status?: number
  retryAfter?: string
  retryAfterMs?: number
  cause?: unknown
}

export class AiError extends Error {
  readonly code: AiErrorCode
  readonly status: number | undefined
  readonly retryAfter: string | undefined
  readonly retryAfterMs: number | undefined

  constructor(code: AiErrorCode, message: string, details: AiErrorDetails = {}) {
    super(message, { cause: details.cause })
    this.name = 'AiError'
    this.code = code
    this.status = details.status
    this.retryAfter = details.retryAfter
    this.retryAfterMs = details.retryAfterMs
  }
}
`

export const anthropicAdapter = (manifest: Manifest) => `import Anthropic from '@anthropic-ai/sdk'
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod'
import { z } from 'zod'
import { getConfig } from '../../config'
import {
  AiError,
  type AiFinishReason,
  type AiRequest,
  type LanguageModel,
  type ObjectResult,
  type TextResult,
} from '../ports/language-model.port'

const errorBodySchema = z.object({ error: z.object({ type: z.string() }) })

const finishReasonOf = (stopReason: string | null): AiFinishReason => {
  if (stopReason === 'end_turn' || stopReason === 'stop_sequence') return 'stop'
  if (stopReason === 'max_tokens') return 'length'
  if (stopReason === 'refusal') return 'refusal'
  return 'other'
}

export function toAiError(error: unknown): AiError {
  if (error instanceof AiError) return error
  if (error instanceof Anthropic.APIConnectionTimeoutError) {
    return new AiError('timeout', 'model request timed out', { cause: error })
  }
  if (error instanceof Anthropic.APIUserAbortError) {
    return new AiError('aborted', 'model request aborted', { cause: error })
  }
  if (error instanceof Anthropic.APIError) {
    const body = errorBodySchema.safeParse(error.error)
    const type = body.success ? body.data.error.type : undefined
    const retryAfterMsHeader = error.headers?.get('retry-after-ms')
    const retryAfterMs = retryAfterMsHeader ? Number(retryAfterMsHeader) : Number.NaN
    const details = {
      status: error.status,
      retryAfter: error.headers?.get('retry-after') ?? undefined,
      ...(Number.isFinite(retryAfterMs) && retryAfterMs >= 0 ? { retryAfterMs } : {}),
      cause: error,
    }
    if (error.status === 401 || error.status === 403 || type === 'authentication_error') {
      return new AiError('auth', 'model provider rejected the credentials', details)
    }
    if (error.status === 429 || type === 'rate_limit_error') {
      return new AiError('rate_limited', 'model provider rate limit reached', details)
    }
    if (error.status === 529 || type === 'overloaded_error') {
      return new AiError('overloaded', 'model provider is overloaded', details)
    }
    return new AiError('provider', error.message, details)
  }
  return new AiError('provider', error instanceof Error ? error.message : 'model request failed', {
    cause: error,
  })
}

const withIdleTimeout = <T>(pending: Promise<T>, ms: number, controller: AbortController) =>
  new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(new AiError('aborted', 'model request aborted'))
    }
    const settle = () => {
      clearTimeout(timer)
      controller.signal.removeEventListener('abort', onAbort)
    }
    const timer = setTimeout(() => {
      settle()
      reject(new AiError('timeout', 'model stream stalled'))
      controller.abort()
    }, ms)
    if (controller.signal.aborted) return onAbort()
    controller.signal.addEventListener('abort', onAbort, { once: true })
    pending.then(
      (value) => {
        settle()
        resolve(value)
      },
      (error) => {
        settle()
        reject(error)
      },
    )
  })

const textOf = (message: Anthropic.Message) =>
  message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('')

const usageOf = (message: Anthropic.Message) => ({
  inputTokens: message.usage.input_tokens,
  outputTokens: message.usage.output_tokens,
})

export type AnthropicLanguageModelOptions = {
  apiKey: string
  model: string
  maxTokens: number
  timeoutMs: number
  baseUrl?: string
  fetch?: typeof fetch
}

export function createAnthropicLanguageModel(
  options: AnthropicLanguageModelOptions,
): LanguageModel {
  const client = new Anthropic({
    apiKey: options.apiKey,
    maxRetries: 0,
    timeout: options.timeoutMs,
    ...(options.baseUrl ? { baseURL: options.baseUrl } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  })

  const params = (request: AiRequest) => ({
    model: request.model ?? options.model,
    max_tokens: request.maxTokens ?? options.maxTokens,
    messages: request.messages,
    ...(request.system === undefined ? {} : { system: request.system }),
  })

  const requestOptions = (request: AiRequest) => ({
    timeout: request.timeoutMs ?? options.timeoutMs,
    ...(request.signal ? { signal: request.signal } : {}),
  })

  const generate = async (
    request: AiRequest,
    extra: { output_config?: Anthropic.Messages.OutputConfig } = {},
  ) => {
    try {
      return await client.messages.create({ ...params(request), ...extra }, requestOptions(request))
    } catch (error) {
      throw toAiError(error)
    }
  }

  return {
    async generateText(request): Promise<TextResult> {
      const message = await generate(request)
      return {
        text: textOf(message),
        finishReason: finishReasonOf(message.stop_reason),
        usage: usageOf(message),
      }
    },
    async generateObject<S extends z.ZodType>(
      schema: S,
      request: AiRequest,
    ): Promise<ObjectResult<z.output<S>>> {
      let format: Anthropic.Messages.JSONOutputFormat
      try {
        const { type, schema: jsonSchema } = zodOutputFormat(schema)
        format = { type, schema: jsonSchema }
      } catch (error) {
        throw new AiError('invalid_output', 'schema cannot be sent as a structured output', {
          cause: error,
        })
      }
      const message = await generate(request, { output_config: { format } })
      const finishReason = finishReasonOf(message.stop_reason)
      if (finishReason === 'length' || finishReason === 'refusal') {
        throw new AiError(
          'invalid_output',
          \`model stopped before completing the object (\${finishReason})\`,
        )
      }
      let json: unknown
      try {
        json = JSON.parse(textOf(message))
      } catch (error) {
        throw new AiError('invalid_output', 'model output is not valid JSON', { cause: error })
      }
      const parsed = schema.safeParse(json)
      if (!parsed.success) {
        throw new AiError(
          'invalid_output',
          parsed.error.issues
            .map((issue) => \`\${issue.path.join('.')}: \${issue.message}\`)
            .join(', '),
        )
      }
      return { object: parsed.data, finishReason, usage: usageOf(message) }
    },
    async *streamText(request) {
      const controller = new AbortController()
      const idleMs = request.timeoutMs ?? options.timeoutMs
      const forwardAbort = () => controller.abort()
      request.signal?.addEventListener('abort', forwardAbort, { once: true })
      if (request.signal?.aborted) controller.abort()
      try {
        const events = await client.messages.create(
          { ...params(request), stream: true },
          { timeout: idleMs, signal: controller.signal },
        )
        const iterator = events[Symbol.asyncIterator]()
        let complete = false
        while (true) {
          const next = await withIdleTimeout(iterator.next(), idleMs, controller)
          if (next.done) break
          const event = next.value
          if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
            yield event.delta.text
          } else if (event.type === 'message_stop') {
            complete = true
          }
        }
        if (request.signal?.aborted) throw new AiError('aborted', 'model request aborted')
        if (!complete) throw new AiError('provider', 'model stream ended before completion')
      } catch (error) {
        throw toAiError(error)
      } finally {
        request.signal?.removeEventListener('abort', forwardAbort)
        controller.abort()
      }
    },
  }
}

${
  manifest.runtime === 'node'
    ? `export function createLanguageModel(
  env: NodeJS.ProcessEnv = process.env,
  options: { fetch?: typeof fetch } = {},
): LanguageModel {`
    : `export function createLanguageModel(
  env: object,
  options: { fetch?: typeof fetch } = {},
): LanguageModel {`
}
  const { aiApiKey, aiBaseUrl, aiModel, aiTimeoutMs, aiMaxTokens } = getConfig(env)
  if (!aiApiKey) {
    const missing = () => new AiError('auth', 'ANTHROPIC_API_KEY is required to call the model')
    return {
      async generateText() {
        throw missing()
      },
      async generateObject() {
        throw missing()
      },
      streamText: () => ({
        [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(missing()) }),
      }),
    }
  }
  return createAnthropicLanguageModel({
    apiKey: aiApiKey,
    model: aiModel,
    maxTokens: aiMaxTokens,
    timeoutMs: aiTimeoutMs,
    ...(aiBaseUrl ? { baseUrl: aiBaseUrl } : {}),
    ...options,
  })
}
`

export const aiConfigSchema = () => `
    ANTHROPIC_API_KEY: z.preprocess(blankToUndefined, z.string().optional()),
    ANTHROPIC_BASE_URL: z.preprocess(blankToUndefined, z.url().optional()),
    AI_MODEL: z.preprocess(blankToUndefined, z.string().default('${AI_DEFAULT_MODEL}')),
    AI_TIMEOUT_MS: z.preprocess(
      blankToUndefined,
      z.coerce.number().int().positive().default(120_000),
    ),
    AI_MAX_TOKENS: z.preprocess(
      blankToUndefined,
      z.coerce.number().int().positive().default(16_000),
    ),`

export const aiConfigRefine = () => `
  .superRefine((env, ctx) => {
    if (env.APP_ENV === 'production' && !env.ANTHROPIC_API_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['ANTHROPIC_API_KEY'],
        message: 'required in production',
      })
    }
  })`

export const aiConfigMapping = () => `
    aiApiKey: env.ANTHROPIC_API_KEY,
    aiBaseUrl: env.ANTHROPIC_BASE_URL,
    aiModel: env.AI_MODEL,
    aiTimeoutMs: env.AI_TIMEOUT_MS,
    aiMaxTokens: env.AI_MAX_TOKENS,`

export const aiSseFile = () => `import type { Context, Env } from 'hono'
import { streamSSE } from 'hono/streaming'
import { AiError } from '../ports/language-model.port'

export function streamTextSse<E extends Env>(
  c: Context<E>,
  source: (signal: AbortSignal) => AsyncIterable<string>,
) {
  return streamSSE(c, async (stream) => {
    const controller = new AbortController()
    stream.onAbort(() => controller.abort())
    try {
      for await (const delta of source(controller.signal)) {
        if (stream.aborted) return
        await stream.writeSSE({ event: 'text', data: JSON.stringify({ delta }) })
      }
      if (stream.aborted) return
      await stream.writeSSE({ event: 'done', data: '{}' })
    } catch (error) {
      if (stream.aborted) return
      const code = error instanceof AiError ? error.code : 'provider'
      await stream.writeSSE({ event: 'error', data: JSON.stringify({ code }) })
    }
  })
}
`

export const aiFakeFile =
  () => `import { AiError, type AiRequest, type LanguageModel } from '../ports/language-model.port'

export type FakeLanguageModelOptions = {
  text?: string
  object?: unknown
  deltas?: string[]
  error?: AiError
}

export function createFakeLanguageModel(options: FakeLanguageModelOptions = {}) {
  const calls: AiRequest[] = []
  const usage = { inputTokens: 0, outputTokens: 0 }
  const begin = (request: AiRequest) => {
    calls.push(request)
    if (options.error) throw options.error
  }
  const model: LanguageModel = {
    async generateText(request) {
      begin(request)
      return { text: options.text ?? '', finishReason: 'stop', usage }
    },
    async generateObject(schema, request) {
      begin(request)
      const parsed = schema.safeParse(options.object)
      if (!parsed.success) {
        throw new AiError('invalid_output', parsed.error.issues.map((i) => i.message).join(', '))
      }
      return { object: parsed.data, finishReason: 'stop', usage }
    },
    async *streamText(request) {
      begin(request)
      yield* options.deltas ?? (options.text ? [options.text] : [])
    },
  }
  return { model, calls }
}
`

export const anthropicTestFile = () => `import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { AiError } from '../ports/language-model.port'
import { createLanguageModel } from './anthropic-language-model.adapter'

const env = { ANTHROPIC_API_KEY: 'sk-test', AI_TIMEOUT_MS: '200' }

const messageBody = (text: string, stopReason = 'end_turn') => ({
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'claude-opus-5-5',
  content: [{ type: 'text', text }],
  stop_reason: stopReason,
  stop_sequence: null,
  usage: { input_tokens: 3, output_tokens: 5 },
})

const sse = (events: { type: string; [key: string]: unknown }[]) =>
  new Response(
    events.map((event) => \`event: \${event.type}\\ndata: \${JSON.stringify(event)}\\n\\n\`).join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  )

const textDelta = (text: string) => ({
  type: 'content_block_delta',
  index: 0,
  delta: { type: 'text_delta', text },
})

const startEvent = {
  type: 'message_start',
  message: { ...messageBody(''), content: [], usage: { input_tokens: 3, output_tokens: 0 } },
}

const textStart = {
  type: 'content_block_start',
  index: 0,
  content_block: { type: 'text', text: '' },
}

const hangingStream = (events: { type: string; [key: string]: unknown }[]) => {
  const encoder = new TextEncoder()
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const event of events) {
          controller.enqueue(
            encoder.encode(\`event: \${event.type}\\ndata: \${JSON.stringify(event)}\\n\\n\`),
          )
        }
      },
    }),
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

const fakeAnthropic = (respond: (body: Record<string, unknown>) => Response) => {
  const calls: { url: string; headers: Headers; body: Record<string, unknown> }[] = []
  const fetchStub: typeof fetch = async (input, init) => {
    const body = JSON.parse(String(init?.body ?? '{}'))
    calls.push({ url: String(input), headers: new Headers(init?.headers), body })
    return respond(body)
  }
  return { calls, fetchStub }
}

const failure = (promise: Promise<unknown>) => promise.catch((caught: unknown) => caught)

const collect = async (stream: AsyncIterable<string>) => {
  const parts: string[] = []
  for await (const part of stream) parts.push(part)
  return parts
}

const errorResponse = (status: number, type: string, headers: Record<string, string> = {}) =>
  Response.json({ type: 'error', error: { type, message: type } }, { status, headers })

describe('anthropic language model', () => {
  it('generates text through the messages endpoint', async () => {
    const { calls, fetchStub } = fakeAnthropic(() => Response.json(messageBody('Hello')))

    const result = await createLanguageModel(env, { fetch: fetchStub }).generateText({
      system: 'Be brief',
      messages: [{ role: 'user', content: 'Hi' }],
    })

    expect(result).toEqual({
      text: 'Hello',
      finishReason: 'stop',
      usage: { inputTokens: 3, outputTokens: 5 },
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toContain('/v1/messages')
    expect(calls[0]?.headers.get('authorization')).toBe('Bearer sk-test')
    expect(calls[0]?.body).toMatchObject({ system: 'Be brief', messages: [{ role: 'user' }] })
  })

  it('lets a request override the model and token limit', async () => {
    const { calls, fetchStub } = fakeAnthropic(() => Response.json(messageBody('ok')))

    await createLanguageModel(env, { fetch: fetchStub }).generateText({
      messages: [{ role: 'user', content: 'Hi' }],
      model: 'claude-haiku-5-5',
      maxTokens: 50,
    })

    expect(calls[0]?.body).toMatchObject({ model: 'claude-haiku-5-5', max_tokens: 50 })
  })

  it('returns an object validated by the schema', async () => {
    const { calls, fetchStub } = fakeAnthropic(() =>
      Response.json(messageBody(JSON.stringify({ title: 'Plan', tags: ['a'] }))),
    )
    const schema = z.object({ title: z.string(), tags: z.array(z.string()) })

    const result = await createLanguageModel(env, { fetch: fetchStub }).generateObject(schema, {
      messages: [{ role: 'user', content: 'Plan it' }],
    })

    expect(result.object).toEqual({ title: 'Plan', tags: ['a'] })
    expect(calls[0]?.body.output_config).toMatchObject({ format: { type: 'json_schema' } })
  })

  it('accepts schemas with formats and bounds', async () => {
    const { fetchStub } = fakeAnthropic(() =>
      Response.json(messageBody(JSON.stringify({ email: 'ada@example.com', n: 2, tags: ['a'] }))),
    )
    const schema = z.object({
      email: z.email(),
      n: z.number().int().min(1),
      tags: z.array(z.string().min(1)),
    })

    const result = await createLanguageModel(env, { fetch: fetchStub }).generateObject(schema, {
      messages: [{ role: 'user', content: 'Plan it' }],
    })

    expect(result.object.n).toBe(2)
  })

  it.each([
    ['output that is not json', messageBody('not json')],
    ['output that fails the schema', messageBody(JSON.stringify({ title: 1 }))],
    ['output cut off by max tokens', messageBody('{"title":', 'max_tokens')],
  ])('rejects %s with invalid_output', async (_name, body) => {
    const { fetchStub } = fakeAnthropic(() => Response.json(body))

    const error = await failure(
      createLanguageModel(env, { fetch: fetchStub }).generateObject(
        z.object({ title: z.string() }),
        {
          messages: [{ role: 'user', content: 'Plan it' }],
        },
      ),
    )

    expect(error).toBeInstanceOf(AiError)
    expect(error).toMatchObject({ code: 'invalid_output' })
  })

  it('streams text deltas', async () => {
    const { calls, fetchStub } = fakeAnthropic(() =>
      sse([
        {
          type: 'message_start',
          message: {
            ...messageBody(''),
            content: [],
            usage: { input_tokens: 3, output_tokens: 0 },
          },
        },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        textDelta('Hel'),
        textDelta('lo'),
        { type: 'content_block_stop', index: 0 },
        {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: 2 },
        },
        { type: 'message_stop' },
      ]),
    )

    const parts = await collect(
      createLanguageModel(env, { fetch: fetchStub }).streamText({
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    )

    expect(parts).toEqual(['Hel', 'lo'])
    expect(calls[0]?.body.stream).toBe(true)
  })

  it.each([
    [401, 'authentication_error', 'auth'],
    [403, 'permission_error', 'auth'],
    [429, 'rate_limit_error', 'rate_limited'],
    [529, 'overloaded_error', 'overloaded'],
    [500, 'api_error', 'provider'],
    [400, 'invalid_request_error', 'provider'],
  ])('maps %i %s to %s', async (status, type, code) => {
    const { fetchStub } = fakeAnthropic(() => errorResponse(status, type))
    const model = createLanguageModel(env, { fetch: fetchStub })
    const request = { messages: [{ role: 'user' as const, content: 'Hi' }] }

    const text = await failure(model.generateText(request))
    const streamed = await failure(collect(model.streamText(request)))

    for (const error of [text, streamed]) {
      expect(error).toBeInstanceOf(AiError)
      expect(error).toMatchObject({ code, status })
    }
  })

  it('keeps retry-after on rate limit errors', async () => {
    const { fetchStub } = fakeAnthropic(() =>
      errorResponse(429, 'rate_limit_error', { 'retry-after': '7' }),
    )

    const error = await failure(
      createLanguageModel(env, { fetch: fetchStub }).generateText({
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    )

    expect(error).toMatchObject({ code: 'rate_limited', retryAfter: '7' })
  })

  it('rejects schemas that cannot be sent as structured output', async () => {
    const { calls, fetchStub } = fakeAnthropic(() => Response.json(messageBody('{}')))

    const error = await failure(
      createLanguageModel(env, { fetch: fetchStub }).generateObject(z.object({ at: z.date() }), {
        messages: [{ role: 'user', content: 'Plan it' }],
      }),
    )

    expect(error).toBeInstanceOf(AiError)
    expect(error).toMatchObject({ code: 'invalid_output' })
    expect(calls).toHaveLength(0)
  })

  it('fails a stream that ends without message_stop', async () => {
    const { fetchStub } = fakeAnthropic(() => sse([startEvent, textStart, textDelta('Hel')]))

    const error = await failure(
      collect(
        createLanguageModel(env, { fetch: fetchStub }).streamText({
          messages: [{ role: 'user', content: 'Hi' }],
        }),
      ),
    )

    expect(error).toMatchObject({ code: 'provider' })
  })

  it('fails a stream that stalls after the first event with timeout', async () => {
    const { fetchStub } = fakeAnthropic(() =>
      hangingStream([startEvent, textStart, textDelta('Hel')]),
    )
    const seen: string[] = []

    const error = await failure(
      (async () => {
        for await (const part of createLanguageModel(
          { ...env, AI_TIMEOUT_MS: '50' },
          { fetch: fetchStub },
        ).streamText({ messages: [{ role: 'user', content: 'Hi' }] })) {
          seen.push(part)
        }
      })(),
    )

    expect(seen).toEqual(['Hel'])
    expect(error).toMatchObject({ code: 'timeout' })
  })

  it('aborts a stream mid-way with aborted', async () => {
    const { fetchStub } = fakeAnthropic(() =>
      hangingStream([startEvent, textStart, textDelta('Hel')]),
    )
    const controller = new AbortController()
    const seen: string[] = []

    const error = await failure(
      (async () => {
        for await (const part of createLanguageModel(env, { fetch: fetchStub }).streamText({
          messages: [{ role: 'user', content: 'Hi' }],
          signal: controller.signal,
        })) {
          seen.push(part)
          controller.abort()
        }
      })(),
    )

    expect(seen).toEqual(['Hel'])
    expect(error).toBeInstanceOf(AiError)
    expect(error).toMatchObject({ code: 'aborted' })
  })

  it('times out slow responses', async () => {
    const hang: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('aborted', 'AbortError')),
        )
      })

    const error = await failure(
      createLanguageModel({ ...env, AI_TIMEOUT_MS: '30' }, { fetch: hang }).generateText({
        messages: [{ role: 'user', content: 'Hi' }],
      }),
    )

    expect(error).toMatchObject({ code: 'timeout' })
  })

  it('builds without a key and fails on use with auth', async () => {
    const model = createLanguageModel({})
    const request = { messages: [{ role: 'user' as const, content: 'Hi' }] }

    expect(await failure(model.generateText(request))).toMatchObject({ code: 'auth' })
    expect(await failure(collect(model.streamText(request)))).toMatchObject({ code: 'auth' })
  })
})
`

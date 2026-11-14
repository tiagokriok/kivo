import { aiResilienceHint, hasResilience, modelStatement } from './ai-templates.js'
import type { Manifest } from './manifest.js'
import { aiTracingHint, tracesAi } from './telemetry-ai-templates.js'
import { tracingAsyncHints } from './telemetry-async-templates.js'

export const WORKERS_AI_ADAPTER_PATH = 'src/shared/adapters/workers-ai-language-model.adapter.ts'
export const WORKERS_AI_TEST_PATH = 'src/shared/adapters/workers-ai-language-model.adapter.test.ts'
export const WORKERS_AI_DEFAULT_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast'
export const WORKERS_AI_DEFAULT_BINDING = 'AI'

export const workersAiProviderHints = (_packageManager?: string, manifest?: Manifest) => [
  `wrangler.jsonc: REQUIRED, add "ai": { "binding": "${WORKERS_AI_DEFAULT_BINDING}" }. No API key needed, usage is billed to your Cloudflare account`,
  `ai: AI_MODEL (default ${WORKERS_AI_DEFAULT_MODEL}), AI_TIMEOUT_MS and AI_MAX_TOKENS (default 2048) are optional`,
  'ai: AI_MODEL / AI_MAX_TOKENS defaults differ per provider; update or unset them if you swapped providers',
  'ai: import getLanguageModel from src/shared/ai/client (not the provider adapter) so swapping providers keeps your imports working',
  'ai: generateObject uses Workers AI JSON mode for the models listed in the adapter (JSON_MODE_MODELS), other models get the schema in the prompt. Output is always validated with your Zod schema',
  'ai: wrangler dev always calls the remote Workers AI (needs a Cloudflare login and bills your account). Test use cases with createFakeLanguageModel from src/shared/ai/fake-model, stream to clients with streamTextSse from src/shared/ai/sse',
  ...(manifest && hasResilience(manifest) ? [aiResilienceHint] : []),
  ...(manifest && tracesAi(manifest) ? [aiTracingHint, ...tracingAsyncHints(manifest)] : []),
]

export const workersAiClientFile = (
  resilient = false,
  traced = false,
) => `${traced ? "import { getConfig } from '../../config'\n" : ''}import { createLanguageModel } from '../adapters/workers-ai-language-model.adapter'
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

export function getLanguageModel(env: object): LanguageModel {
  const cached = models.get(env)
  if (cached) return cached
${modelStatement(resilient, traced, 'cloudflare.workers_ai')}
  models.set(env, model)
  return model
}
`

export const workersAiAdapter = () => `import { z } from 'zod'
import { getConfig } from '../../config'
import {
  AiError,
  type AiFinishReason,
  type AiRequest,
  type LanguageModel,
  type ObjectResult,
  type TextResult,
} from '../ports/language-model.port'

export const JSON_MODE_MODELS: readonly string[] = [
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  '@cf/meta/llama-3.1-8b-instruct',
  '@cf/meta/llama-3-8b-instruct',
  '@hf/nousresearch/hermes-2-pro-mistral-7b',
  '@cf/deepseek-ai/deepseek-r1-distill-qwen-32b',
]

export type WorkersAiBinding = {
  run(
    model: string,
    inputs: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>
}

const bindingSchema = z.custom<WorkersAiBinding>(
  (value) =>
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { run?: unknown }).run === 'function',
)

const usageSchema = z.object({
  prompt_tokens: z.number().optional(),
  completion_tokens: z.number().optional(),
})

const completionSchema = z.object({
  response: z.unknown().optional(),
  choices: z
    .array(
      z.object({
        message: z.object({ content: z.string().nullish() }).optional(),
        finish_reason: z.string().nullish(),
      }),
    )
    .optional(),
  usage: usageSchema.optional(),
})

const chunkSchema = z.object({
  response: z.string().nullish(),
  choices: z
    .array(
      z.object({
        delta: z.object({ content: z.string().nullish() }).optional(),
        finish_reason: z.string().nullish(),
      }),
    )
    .optional(),
})

const finishReasonOf = (reason: string | null | undefined): AiFinishReason => {
  if (reason === undefined || reason === null || reason === 'stop') return 'stop'
  if (reason === 'length') return 'length'
  if (reason === 'content_filter') return 'refusal'
  return 'other'
}

export function toAiError(error: unknown): AiError {
  if (error instanceof AiError) return error
  const message = error instanceof Error ? error.message : 'model request failed'
  if (error instanceof Error && error.name === 'AbortError') {
    return new AiError('aborted', 'model request aborted', { cause: error })
  }
  if (/JSON Mode couldn't be met/i.test(message)) {
    return new AiError('invalid_output', 'model could not satisfy the JSON schema', {
      cause: error,
    })
  }
  if (/\\b(401|403)\\b|authentication|unauthori[sz]ed|not authori[sz]ed/i.test(message)) {
    return new AiError('auth', 'Workers AI rejected the request credentials', {
      cause: error,
    })
  }
  if (/\\b(429|3036)\\b|rate limit|too many requests|allocation/i.test(message)) {
    return new AiError('rate_limited', 'Workers AI rate limit reached', { cause: error })
  }
  if (/\\b(3040|503)\\b|capacity|overloaded|temporarily/i.test(message)) {
    return new AiError('overloaded', 'Workers AI is at capacity', { cause: error })
  }
  return new AiError('provider', message, { cause: error })
}

const settle = <T>(
  pending: Promise<T>,
  ms: number,
  controller: AbortController,
  external?: AbortSignal,
) =>
  new Promise<T>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer)
      external?.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      cleanup()
      reject(new AiError('aborted', 'model request aborted'))
      controller.abort()
    }
    const timer = setTimeout(() => {
      cleanup()
      reject(new AiError('timeout', 'model request timed out'))
      controller.abort()
    }, ms)
    if (external?.aborted) return onAbort()
    external?.addEventListener('abort', onAbort, { once: true })
    pending.then(
      (value) => {
        cleanup()
        resolve(value)
      },
      (error) => {
        cleanup()
        reject(error)
      },
    )
  })

const textOf = (raw: unknown) => {
  const parsed = completionSchema.safeParse(raw)
  if (!parsed.success) throw new AiError('provider', 'unexpected Workers AI response shape')
  const { response, choices, usage } = parsed.data
  const content = choices?.[0]?.message?.content
  let text = ''
  if (typeof content === 'string') text = content
  else if (typeof response === 'string') text = response
  else if (response !== undefined && response !== null) text = JSON.stringify(response)
  return {
    text,
    finishReason: finishReasonOf(choices?.[0]?.finish_reason),
    usage: {
      inputTokens: usage?.prompt_tokens ?? 0,
      outputTokens: usage?.completion_tokens ?? 0,
    },
  }
}

const stripFence = (text: string) => {
  const fenced = /^\\s*\`\`\`(?:json)?\\s*([\\s\\S]*?)\\s*\`\`\`\\s*$/.exec(text)
  return fenced?.[1] ?? text
}

const isByteStream = (value: unknown): value is ReadableStream<Uint8Array> =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as { getReader?: unknown }).getReader === 'function'

export type WorkersAiLanguageModelOptions = {
  binding: WorkersAiBinding
  model: string
  maxTokens: number
  timeoutMs: number
}

export function createWorkersAiLanguageModel(
  options: WorkersAiLanguageModelOptions,
): LanguageModel {
  const inputs = (request: AiRequest, extra: Record<string, unknown> = {}) => ({
    messages: [
      ...(request.system === undefined
        ? []
        : [{ role: 'system' as const, content: request.system }]),
      ...request.messages,
    ],
    max_tokens: request.maxTokens ?? options.maxTokens,
    ...extra,
  })

  const call = async (request: AiRequest, extra: Record<string, unknown> = {}) => {
    const controller = new AbortController()
    try {
      return await settle(
        options.binding.run(request.model ?? options.model, inputs(request, extra), {
          signal: controller.signal,
        }),
        request.timeoutMs ?? options.timeoutMs,
        controller,
        request.signal,
      )
    } catch (error) {
      throw toAiError(error)
    }
  }

  return {
    async generateText(request): Promise<TextResult> {
      return textOf(await call(request))
    },
    async generateObject<S extends z.ZodType>(
      schema: S,
      request: AiRequest,
    ): Promise<ObjectResult<z.output<S>>> {
      let jsonSchema: Record<string, unknown>
      try {
        jsonSchema = z.toJSONSchema(schema) as Record<string, unknown>
      } catch (error) {
        throw new AiError('invalid_output', 'schema cannot be sent as a JSON schema', {
          cause: error,
        })
      }
      const model = request.model ?? options.model
      const jsonMode = JSON_MODE_MODELS.includes(model)
      const guided = jsonMode
        ? request
        : {
            ...request,
            system: [
              request.system,
              \`Respond with only a JSON value matching this JSON schema, no prose and no code fences: \${JSON.stringify(jsonSchema)}\`,
            ]
              .filter(Boolean)
              .join('\\n\\n'),
          }
      const result = textOf(
        await call(
          guided,
          jsonMode ? { response_format: { type: 'json_schema', json_schema: jsonSchema } } : {},
        ),
      )
      if (result.finishReason === 'length' || result.finishReason === 'refusal') {
        throw new AiError(
          'invalid_output',
          \`model stopped before completing the object (\${result.finishReason})\`,
        )
      }
      let json: unknown
      try {
        json = JSON.parse(stripFence(result.text))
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
      return { object: parsed.data, finishReason: result.finishReason, usage: result.usage }
    },
    async *streamText(request) {
      const controller = new AbortController()
      const idleMs = request.timeoutMs ?? options.timeoutMs
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
      try {
        const raw = await settle(
          options.binding.run(request.model ?? options.model, inputs(request, { stream: true }), {
            signal: controller.signal,
          }),
          idleMs,
          controller,
          request.signal,
        )
        if (!isByteStream(raw)) {
          const { text } = textOf(raw)
          if (text) yield text
          return
        }
        reader = raw.getReader()
        const decoder = new TextDecoder()
        let pending = ''
        let complete = false
        const handle = (line: string) => {
          if (!line.startsWith('data:')) return undefined
          const payload = line.slice(5).trim()
          if (payload === '[DONE]') {
            complete = true
            return undefined
          }
          let json: unknown
          try {
            json = JSON.parse(payload)
          } catch {
            throw new AiError('provider', 'model stream sent a malformed event')
          }
          const chunk = chunkSchema.safeParse(json)
          if (!chunk.success) throw new AiError('provider', 'model stream sent an unexpected event')
          const choice = chunk.data.choices?.[0]
          if (choice?.finish_reason) complete = true
          return choice?.delta?.content ?? chunk.data.response ?? undefined
        }
        while (!complete) {
          const next = await settle(reader.read(), idleMs, controller, request.signal)
          if (next.done) break
          pending += decoder.decode(next.value, { stream: true })
          const lines = pending.split('\\n')
          pending = lines.pop() ?? ''
          for (const line of lines) {
            const delta = handle(line.trim())
            if (delta) yield delta
          }
        }
        if (!complete && pending.trim()) {
          const delta = handle(pending.trim())
          if (delta) yield delta
        }
        if (!complete) throw new AiError('provider', 'model stream ended before completion')
      } catch (error) {
        throw toAiError(error)
      } finally {
        controller.abort()
        reader?.cancel().catch(() => undefined)
      }
    },
  }
}

const failing = (error: AiError): LanguageModel => ({
  async generateText() {
    throw error
  },
  async generateObject() {
    throw error
  },
  streamText: () => ({
    [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(error) }),
  }),
})

export function createLanguageModel(
  env: object,
  options: { binding?: WorkersAiBinding } = {},
): LanguageModel {
  const { aiModel, aiTimeoutMs, aiMaxTokens } = getConfig(env)
  const binding = bindingSchema.safeParse(options.binding ?? (env as Record<string, unknown>).AI)
  if (!binding.success) {
    return failing(
      new AiError(
        'provider',
        \`Workers AI binding "${WORKERS_AI_DEFAULT_BINDING}" not found. Declare it under "ai" in wrangler.jsonc\`,
      ),
    )
  }
  return createWorkersAiLanguageModel({
    binding: binding.data,
    model: aiModel,
    maxTokens: aiMaxTokens,
    timeoutMs: aiTimeoutMs,
  })
}
`

export const workersAiTestFile = () => `import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { AiError } from '../ports/language-model.port'
import { createLanguageModel, type WorkersAiBinding } from './workers-ai-language-model.adapter'

const JSON_MODEL = '${WORKERS_AI_DEFAULT_MODEL}'
const PLAIN_MODEL = '@cf/mistral/mistral-7b-instruct-v0.1'

type Call = { model: string; inputs: Record<string, unknown> }

const fakeBinding = (respond: (call: Call) => unknown | Promise<unknown>) => {
  const calls: Call[] = []
  const binding: WorkersAiBinding = {
    async run(model, inputs) {
      const call = { model, inputs }
      calls.push(call)
      return respond(call)
    },
  }
  return { calls, binding, env: { AI: binding, AI_TIMEOUT_MS: '200' } }
}

const stream = (chunks: string[], { hang = false } = {}) => {
  const encoder = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      if (!hang) controller.close()
    },
  })
}

const failure = (promise: Promise<unknown>) => promise.catch((caught: unknown) => caught)

const collect = async (source: AsyncIterable<string>) => {
  const parts: string[] = []
  for await (const part of source) parts.push(part)
  return parts
}

const ask = { messages: [{ role: 'user' as const, content: 'Hi' }] }

describe('workers ai language model', () => {
  it('generates text from the legacy response shape', async () => {
    const { calls, env } = fakeBinding(() => ({
      response: 'Hello',
      usage: { prompt_tokens: 3, completion_tokens: 5 },
    }))

    const result = await createLanguageModel(env).generateText({ ...ask, system: 'Be brief' })

    expect(result).toEqual({
      text: 'Hello',
      finishReason: 'stop',
      usage: { inputTokens: 3, outputTokens: 5 },
    })
    expect(calls[0]?.inputs.messages).toEqual([
      { role: 'system', content: 'Be brief' },
      { role: 'user', content: 'Hi' },
    ])
  })

  it('generates text from the chat completion shape', async () => {
    const { env } = fakeBinding(() => ({
      choices: [{ message: { content: 'Hey' }, finish_reason: 'length' }],
    }))

    const result = await createLanguageModel(env).generateText(ask)

    expect(result.text).toBe('Hey')
    expect(result.finishReason).toBe('length')
  })

  it('lets a request override the model and token limit', async () => {
    const { calls, env } = fakeBinding(() => ({ response: 'ok' }))

    await createLanguageModel(env).generateText({ ...ask, model: PLAIN_MODEL, maxTokens: 50 })

    expect(calls[0]).toMatchObject({ model: PLAIN_MODEL, inputs: { max_tokens: 50 } })
  })

  it('uses json mode for supported models and validates the object', async () => {
    const { calls, env } = fakeBinding(() => ({ response: { title: 'Plan', tags: ['a'] } }))
    const schema = z.object({ title: z.string(), tags: z.array(z.string()) })

    const result = await createLanguageModel({ ...env, AI_MODEL: JSON_MODEL }).generateObject(
      schema,
      ask,
    )

    expect(result.object).toEqual({ title: 'Plan', tags: ['a'] })
    expect(calls[0]?.inputs.response_format).toMatchObject({ type: 'json_schema' })
  })

  it('falls back to prompt plus validation for other models', async () => {
    const { calls, env } = fakeBinding(() => ({ response: '\`\`\`json\\n{"title":"Plan"}\\n\`\`\`' }))

    const result = await createLanguageModel({ ...env, AI_MODEL: PLAIN_MODEL }).generateObject(
      z.object({ title: z.string() }),
      { ...ask, system: 'Plan things' },
    )

    expect(result.object).toEqual({ title: 'Plan' })
    expect(calls[0]?.inputs.response_format).toBeUndefined()
    expect(JSON.stringify(calls[0]?.inputs.messages)).toContain('JSON schema')
  })

  it.each([
    ['output that is not json', { response: 'not json' }],
    ['output that fails the schema', { response: { title: 1 } }],
    [
      'output cut off by max tokens',
      { choices: [{ message: { content: '{"title":' }, finish_reason: 'length' }] },
    ],
  ])('rejects %s with invalid_output', async (_name, body) => {
    const { env } = fakeBinding(() => body)

    const error = await failure(
      createLanguageModel(env).generateObject(z.object({ title: z.string() }), ask),
    )

    expect(error).toBeInstanceOf(AiError)
    expect(error).toMatchObject({ code: 'invalid_output' })
  })

  it('rejects schemas that cannot be sent as a json schema', async () => {
    const { calls, env } = fakeBinding(() => ({ response: '{}' }))

    const error = await failure(
      createLanguageModel(env).generateObject(z.object({ at: z.date() }), ask),
    )

    expect(error).toMatchObject({ code: 'invalid_output' })
    expect(calls).toHaveLength(0)
  })

  it('streams legacy response deltas', async () => {
    const { calls, env } = fakeBinding(() =>
      stream(['data: {"response":"Hel"}\\n\\n', 'data: {"response":"lo"}\\n\\ndata: [DONE]\\n\\n']),
    )

    const parts = await collect(createLanguageModel(env).streamText(ask))

    expect(parts).toEqual(['Hel', 'lo'])
    expect(calls[0]?.inputs.stream).toBe(true)
  })

  it('streams chat completion deltas split across chunks', async () => {
    const { env } = fakeBinding(() =>
      stream([
        'data: {"choices":[{"delta":{"content":"Hel"}}]}\\n\\ndata: {"choices":[{"del',
        'ta":{"content":"lo"}}]}\\n\\ndata: [DONE]\\n\\n',
      ]),
    )

    expect(await collect(createLanguageModel(env).streamText(ask))).toEqual(['Hel', 'lo'])
  })

  it('yields the whole text when the binding ignores streaming', async () => {
    const { env } = fakeBinding(() => ({ response: 'All at once' }))

    expect(await collect(createLanguageModel(env).streamText(ask))).toEqual(['All at once'])
  })

  it('fails a stream that ends without completion', async () => {
    const { env } = fakeBinding(() => stream(['data: {"response":"Hel"}\\n\\n']))

    const error = await failure(collect(createLanguageModel(env).streamText(ask)))

    expect(error).toMatchObject({ code: 'provider' })
  })

  it('fails a stream that stalls with timeout', async () => {
    const { env } = fakeBinding(() => stream(['data: {"response":"Hel"}\\n\\n'], { hang: true }))
    const seen: string[] = []

    const error = await failure(
      (async () => {
        for await (const part of createLanguageModel({ ...env, AI_TIMEOUT_MS: '50' }).streamText(
          ask,
        )) {
          seen.push(part)
        }
      })(),
    )

    expect(seen).toEqual(['Hel'])
    expect(error).toMatchObject({ code: 'timeout' })
  })

  it('aborts a stream mid-way with aborted', async () => {
    const { env } = fakeBinding(() => stream(['data: {"response":"Hel"}\\n\\n'], { hang: true }))
    const controller = new AbortController()
    const seen: string[] = []

    const error = await failure(
      (async () => {
        for await (const part of createLanguageModel(env).streamText({
          ...ask,
          signal: controller.signal,
        })) {
          seen.push(part)
          controller.abort()
        }
      })(),
    )

    expect(seen).toEqual(['Hel'])
    expect(error).toMatchObject({ code: 'aborted' })
  })

  it.each([
    ['3040: Capacity temporarily exceeded, please try again', 'overloaded'],
    ['429 Too Many Requests', 'rate_limited'],
    ['3036: you have used up your daily free allocation of 10,000 neurons', 'rate_limited'],
    ['401 Unauthorized', 'auth'],
    ["JSON Mode couldn't be met", 'invalid_output'],
    ['5016: something broke', 'provider'],
  ])('maps "%s" to %s', async (message, code) => {
    const { env } = fakeBinding(() => {
      throw new Error(message)
    })
    const model = createLanguageModel(env)

    const text = await failure(model.generateText(ask))
    const streamed = await failure(collect(model.streamText(ask)))

    for (const error of [text, streamed]) {
      expect(error).toBeInstanceOf(AiError)
      expect(error).toMatchObject({ code })
    }
  })

  it('times out slow responses', async () => {
    const { env } = fakeBinding(() => new Promise(() => undefined))

    const error = await failure(
      createLanguageModel({ ...env, AI_TIMEOUT_MS: '30' }).generateText(ask),
    )

    expect(error).toMatchObject({ code: 'timeout' })
  })

  it('builds without the binding and fails on use', async () => {
    const model = createLanguageModel({})

    expect(await failure(model.generateText(ask))).toMatchObject({ code: 'provider' })
    expect(await failure(collect(model.streamText(ask)))).toMatchObject({ code: 'provider' })
  })
})
`

export const workersAiConfigSchema = () => `
    AI_MODEL: z.preprocess(
      blankToUndefined,
      z.string().default('${WORKERS_AI_DEFAULT_MODEL}'),
    ),
    AI_TIMEOUT_MS: z.preprocess(
      blankToUndefined,
      z.coerce.number().int().positive().default(120_000),
    ),
    AI_MAX_TOKENS: z.preprocess(
      blankToUndefined,
      z.coerce.number().int().positive().default(2_048),
    ),`

export const workersAiConfigMapping = () => `
    aiModel: env.AI_MODEL,
    aiTimeoutMs: env.AI_TIMEOUT_MS,
    aiMaxTokens: env.AI_MAX_TOKENS,`

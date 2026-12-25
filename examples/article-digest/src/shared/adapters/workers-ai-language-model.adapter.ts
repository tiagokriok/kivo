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

export const JSON_MODE_MODELS: readonly string[] = ['@cf/meta/llama-3.3-70b-instruct-fp8-fast']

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
  if (/\b(401|403)\b|authentication|unauthori[sz]ed|not authori[sz]ed/i.test(message)) {
    return new AiError('auth', 'Workers AI rejected the request credentials', {
      cause: error,
    })
  }
  if (/\b(429|3036)\b|rate limit|too many requests|allocation/i.test(message)) {
    return new AiError('rate_limited', 'Workers AI rate limit reached', { cause: error })
  }
  if (/\b(3040|503)\b|capacity|overloaded|temporarily/i.test(message)) {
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
  const fenced = /^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/.exec(text)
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
              `Respond with only a JSON value matching this JSON schema, no prose and no code fences: ${JSON.stringify(jsonSchema)}`,
            ]
              .filter(Boolean)
              .join('\n\n'),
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
          `model stopped before completing the object (${result.finishReason})`,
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
            .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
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
          const lines = pending.split('\n')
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
        `Workers AI binding "AI" not found. Declare it under "ai" in wrangler.jsonc`,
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

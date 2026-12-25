import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { AiError } from '../ports/language-model.port'
import { createLanguageModel, type WorkersAiBinding } from './workers-ai-language-model.adapter'

const JSON_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast'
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
    const { calls, env } = fakeBinding(() => ({ response: '```json\n{"title":"Plan"}\n```' }))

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
      stream(['data: {"response":"Hel"}\n\n', 'data: {"response":"lo"}\n\ndata: [DONE]\n\n']),
    )

    const parts = await collect(createLanguageModel(env).streamText(ask))

    expect(parts).toEqual(['Hel', 'lo'])
    expect(calls[0]?.inputs.stream).toBe(true)
  })

  it('streams chat completion deltas split across chunks', async () => {
    const { env } = fakeBinding(() =>
      stream([
        'data: {"choices":[{"delta":{"content":"Hel"}}]}\n\ndata: {"choices":[{"del',
        'ta":{"content":"lo"}}]}\n\ndata: [DONE]\n\n',
      ]),
    )

    expect(await collect(createLanguageModel(env).streamText(ask))).toEqual(['Hel', 'lo'])
  })

  it('yields the whole text when the binding ignores streaming', async () => {
    const { env } = fakeBinding(() => ({ response: 'All at once' }))

    expect(await collect(createLanguageModel(env).streamText(ask))).toEqual(['All at once'])
  })

  it('fails a stream that ends without completion', async () => {
    const { env } = fakeBinding(() => stream(['data: {"response":"Hel"}\n\n']))

    const error = await failure(collect(createLanguageModel(env).streamText(ask)))

    expect(error).toMatchObject({ code: 'provider' })
  })

  it('fails a stream that stalls with timeout', async () => {
    const { env } = fakeBinding(() => stream(['data: {"response":"Hel"}\n\n'], { hang: true }))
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
    const { env } = fakeBinding(() => stream(['data: {"response":"Hel"}\n\n'], { hang: true }))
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

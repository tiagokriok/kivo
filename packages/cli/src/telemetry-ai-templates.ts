import type { Manifest } from './manifest.js'
import { isTraced } from './telemetry-async-templates.js'

export const TELEMETRY_AI_PATH = 'src/shared/telemetry/ai.ts'
export const TELEMETRY_AI_TEST_PATH = 'src/shared/telemetry/ai.test.ts'

export const tracesAi = (manifest: Manifest) =>
  isTraced(manifest) && Boolean(manifest.capabilities.ai)

export const aiTracingFiles = (manifest: Manifest): Record<string, string> =>
  tracesAi(manifest)
    ? {
        [TELEMETRY_AI_PATH]: aiTracingFile(manifest),
        [TELEMETRY_AI_TEST_PATH]: aiTracingTestFile(),
      }
    : {}

export const aiTracingHint =
  'telemetry: every model call is a "chat <model>" span (GenAI semantic conventions: gen_ai.provider.name, gen_ai.request.model, token usage and finish reason) under the active request span. Prompts and completions are never recorded. A streamed call ends its span when the stream ends, and token usage and finish reason are not known for streams'

export const aiTracingFile = (
  manifest: Manifest,
) => `import { type Context, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api'
import {
  AiError,
  type AiFinishReason,
  type AiRequest,
  type AiUsage,
  type LanguageModel,
} from '../ports/language-model.port'
import type { Telemetry } from '../ports/telemetry.port'
import { activeContext, runInContext } from './tracing'

const FLUSH_AFTER_STREAM = ${manifest.runtime !== 'node'}

export type AiTraceOptions = {
  provider: string
  model: string
  telemetry: () => Telemetry | undefined
}

const errorType = (error: unknown) =>
  error instanceof AiError ? error.code : error instanceof Error ? error.name : 'Error'

export function traceLanguageModel(model: LanguageModel, options: AiTraceOptions): LanguageModel {
  const start = (request: AiRequest, parent: Context) => {
    const telemetry = options.telemetry()
    if (!telemetry?.enabled) return undefined
    const name = request.model ?? options.model
    const span = telemetry.tracer.startSpan(
      \`chat \${name}\`,
      {
        kind: SpanKind.CLIENT,
        attributes: {
          'gen_ai.operation.name': 'chat',
          'gen_ai.provider.name': options.provider,
          'gen_ai.request.model': name,
          ...(request.maxTokens === undefined
            ? {}
            : { 'gen_ai.request.max_tokens': request.maxTokens }),
        },
      },
      parent,
    )
    return { span, telemetry }
  }

  const traced = async <T extends { finishReason: AiFinishReason; usage: AiUsage }>(
    request: AiRequest,
    call: () => Promise<T>,
  ): Promise<T> => {
    const parent = activeContext()
    const started = start(request, parent)
    if (!started) return call()
    const { span } = started
    try {
      const result = await runInContext(trace.setSpan(parent, span), call)
      span.setAttributes({
        'gen_ai.usage.input_tokens': result.usage.inputTokens,
        'gen_ai.usage.output_tokens': result.usage.outputTokens,
        'gen_ai.response.finish_reasons': [result.finishReason],
      })
      return result
    } catch (error) {
      span.setAttribute('error.type', errorType(error))
      span.setStatus({ code: SpanStatusCode.ERROR })
      throw error
    } finally {
      span.end()
    }
  }

  return {
    generateText: (request) => traced(request, () => model.generateText(request)),
    generateObject: (schema, request) =>
      traced(request, () => model.generateObject(schema, request)),
    streamText(request) {
      const parent = activeContext()
      return (async function* () {
        const started = start(request, parent)
        if (!started) {
          yield* model.streamText(request)
          return
        }
        const { span, telemetry } = started
        const inside = trace.setSpan(parent, span)
        const iterator = runInContext(inside, () =>
          model.streamText(request)[Symbol.asyncIterator](),
        )
        try {
          for (;;) {
            const next = await runInContext(inside, () => iterator.next())
            if (next.done) return
            yield next.value
          }
        } catch (error) {
          span.setAttribute('error.type', errorType(error))
          span.setStatus({ code: SpanStatusCode.ERROR })
          throw error
        } finally {
          await Promise.resolve(iterator.return?.()).catch(() => undefined)
          span.end()
          if (FLUSH_AFTER_STREAM) await telemetry.flush()
        }
      })()
    },
  }
}
`

export const aiTracingTestFile =
  () => `import { ROOT_CONTEXT, SpanKind, trace } from '@opentelemetry/api'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { AiError, type LanguageModel } from '../ports/language-model.port'
import { traceLanguageModel } from './ai'
import { createRecordingTelemetry, parentSpanId } from './memory-exporter'
import { activeContext, runInContext } from './tracing'

const ask = { messages: [{ role: 'user' as const, content: 'secret-prompt' }] }

const model: LanguageModel = {
  generateText: async () => ({
    text: 'secret-completion',
    finishReason: 'length',
    usage: { inputTokens: 11, outputTokens: 7 },
  }),
  generateObject: async (schema) => ({
    object: schema.parse({ answer: 'secret-completion' }),
    finishReason: 'stop',
    usage: { inputTokens: 3, outputTokens: 2 },
  }),
  async *streamText() {
    yield 'secret-'
    yield 'completion'
  },
}

const failing: LanguageModel = {
  generateText: async () => {
    throw new AiError('rate_limited', 'secret-completion')
  },
  generateObject: async () => {
    throw new AiError('invalid_output', 'secret-completion')
  },
  async *streamText() {
    yield 'secret-'
    throw new AiError('overloaded', 'secret-completion')
  },
}

const setup = (inner: LanguageModel) => {
  const recording = createRecordingTelemetry()
  const traced = traceLanguageModel(inner, {
    provider: 'test-provider',
    model: 'test-model',
    telemetry: () => recording.telemetry,
  })
  return { ...recording, traced }
}

describe('language model spans', () => {
  it('records one span per call with GenAI attributes under the active span', async () => {
    const { telemetry, named, traced } = setup(model)
    const request = telemetry.tracer.startSpan('request')

    await runInContext(trace.setSpan(ROOT_CONTEXT, request), async () => {
      await traced.generateText(ask)
      await traced.generateObject(z.object({ answer: z.string() }), { ...ask, model: 'other' })
    })
    request.end()
    await telemetry.flush()

    const text = named('chat test-model')
    const object = named('chat other')
    expect(text?.kind).toBe(SpanKind.CLIENT)
    expect(text?.attributes).toMatchObject({
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': 'test-provider',
      'gen_ai.request.model': 'test-model',
      'gen_ai.usage.input_tokens': 11,
      'gen_ai.usage.output_tokens': 7,
      'gen_ai.response.finish_reasons': ['length'],
    })
    expect(object?.attributes['gen_ai.usage.output_tokens']).toBe(2)
    expect(parentSpanId(text)).toBe(named('request')?.spanContext().spanId)
    expect(parentSpanId(object)).toBe(named('request')?.spanContext().spanId)
  })

  it('never records prompts or completions', async () => {
    const { telemetry, spans, traced } = setup(model)

    await traced.generateText(ask)
    for await (const chunk of traced.streamText(ask)) void chunk
    await telemetry.flush()

    expect(spans).toHaveLength(2)
    expect(
      JSON.stringify(spans.map((span) => [span.name, span.attributes, span.events])),
    ).not.toMatch(/secret/)
  })

  it('ends a streamed span when the stream ends', async () => {
    const { telemetry, spans, traced } = setup(model)

    const iterator = traced.streamText(ask)[Symbol.asyncIterator]()
    await iterator.next()
    await telemetry.flush()
    expect(spans).toHaveLength(0)
    await iterator.next()
    await iterator.next()
    await telemetry.flush()

    expect(spans.map((span) => span.name)).toEqual(['chat test-model'])
  })

  it('runs the stream inside the span so nested spans attach to it', async () => {
    const { telemetry, named, traced } = setup({
      ...model,
      async *streamText() {
        telemetry.tracer.startSpan('inner', {}, activeContext()).end()
        yield 'chunk'
        telemetry.tracer.startSpan('later', {}, activeContext()).end()
      },
    })

    for await (const chunk of traced.streamText(ask)) void chunk
    await telemetry.flush()

    expect(parentSpanId(named('inner'))).toBe(named('chat test-model')?.spanContext().spanId)
    expect(parentSpanId(named('later'))).toBe(named('chat test-model')?.spanContext().spanId)
  })

  it('ends the span when the consumer stops early', async () => {
    const { telemetry, spans, traced } = setup(model)

    for await (const chunk of traced.streamText(ask)) {
      void chunk
      break
    }
    await telemetry.flush()

    expect(spans).toHaveLength(1)
  })

  it('marks failures with the error code and keeps the message out', async () => {
    const { telemetry, spans, traced } = setup(failing)

    await expect(traced.generateText(ask)).rejects.toThrow(AiError)
    await expect(traced.generateObject(z.object({ answer: z.string() }), ask)).rejects.toThrow(
      AiError,
    )
    await expect(
      (async () => {
        for await (const chunk of traced.streamText(ask)) void chunk
      })(),
    ).rejects.toThrow(AiError)
    await telemetry.flush()

    expect(spans.map((span) => span.status.code)).toEqual([2, 2, 2])
    expect(spans.map((span) => span.attributes['error.type'])).toEqual([
      'rate_limited',
      'invalid_output',
      'overloaded',
    ])
    expect(JSON.stringify(spans.map((span) => [span.attributes, span.events]))).not.toMatch(
      /secret/,
    )
  })

  it('passes calls through when telemetry is disabled', async () => {
    const traced = traceLanguageModel(model, {
      provider: 'test-provider',
      model: 'test-model',
      telemetry: () => undefined,
    })

    expect((await traced.generateText(ask)).text).toBe('secret-completion')
    const chunks: string[] = []
    for await (const chunk of traced.streamText(ask)) chunks.push(chunk)
    expect(chunks.join('')).toBe('secret-completion')
  })
})
`

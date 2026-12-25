import { AiError, type AiRequest, type LanguageModel } from '../ports/language-model.port'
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

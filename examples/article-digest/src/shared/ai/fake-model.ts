import { AiError, type AiRequest, type LanguageModel } from '../ports/language-model.port'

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

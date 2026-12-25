import type { z } from 'zod'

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

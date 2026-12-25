import type { Context, Env } from 'hono'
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

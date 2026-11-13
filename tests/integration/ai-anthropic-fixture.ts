import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

export type SeenRequest = {
  path: string
  apiKey: string | undefined
  body: Record<string, unknown>
}

const message = (text: string) => ({
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'claude-opus-5-5',
  content: [{ type: 'text', text }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 3, output_tokens: 5 },
})

const streamEvents = (deltas: string[]) => [
  {
    type: 'message_start',
    message: { ...message(''), content: [], usage: { input_tokens: 3, output_tokens: 0 } },
  },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  ...deltas.map((text) => ({
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text },
  })),
  { type: 'content_block_stop', index: 0 },
  {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: 2 },
  },
  { type: 'message_stop' },
]

const failures: Record<string, { status: number; type: string; headers?: Record<string, string> }> =
  {
    'rate-limit': { status: 429, type: 'rate_limit_error', headers: { 'retry-after': '3' } },
    overloaded: { status: 529, type: 'overloaded_error' },
    unauthorized: { status: 401, type: 'authentication_error' },
  }

export async function startFakeAnthropic() {
  const seen: SeenRequest[] = []
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}') as Record<string, unknown>
      seen.push({
        path: req.url ?? '',
        apiKey: req.headers.authorization?.replace(/^Bearer /, ''),
        body,
      })
      const messages = (body.messages ?? []) as { content: string }[]
      const prompt = messages.at(-1)?.content ?? ''
      const failure = failures[prompt]
      if (failure) {
        res.writeHead(failure.status, { 'content-type': 'application/json', ...failure.headers })
        res.end(
          JSON.stringify({ type: 'error', error: { type: failure.type, message: failure.type } }),
        )
      } else if (prompt === 'slow') {
        setTimeout(() => res.end('{}'), 3_000).unref()
      } else if (body.stream && (prompt === 'stall' || prompt === 'truncate')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const partial = streamEvents(['Hel']).slice(0, 3)
        res.write(partial.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''))
        if (prompt === 'truncate') res.end()
      } else if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(
          streamEvents(['Hel', 'lo'])
            .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
            .join(''),
        )
      } else {
        const text = body.output_config ? JSON.stringify({ title: 'Plan' }) : 'Hello'
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(message(text)))
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    close: async () => {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

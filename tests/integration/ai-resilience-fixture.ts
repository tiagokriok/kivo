import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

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

const toSse = (events: { type: string }[]) =>
  events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')

const failing = (
  res: ServerResponse,
  status: number,
  type: string,
  wait = '0',
  waitMs?: string,
) => {
  res.writeHead(status, {
    'content-type': 'application/json',
    'retry-after': wait,
    ...(waitMs ? { 'retry-after-ms': waitMs } : {}),
  })
  res.end(JSON.stringify({ type: 'error', error: { type, message: type } }))
}

export async function startFlakyAnthropic() {
  const hits = new Map<string, number>()
  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}') as {
        stream?: boolean
        messages?: { content: string }[]
      }
      const prompt = body.messages?.at(-1)?.content ?? ''
      const count = (hits.get(prompt) ?? 0) + 1
      hits.set(prompt, count)
      if (prompt === 'limited' && count === 1) return failing(res, 429, 'rate_limit_error', '1')
      if (prompt === 'limited-ms' && count === 1) {
        return failing(res, 429, 'rate_limit_error', '30', '1000')
      }
      if (prompt === 'overloaded' && count <= 2) return failing(res, 529, 'overloaded_error')
      if (prompt === 'always-limited') return failing(res, 429, 'rate_limit_error')
      if (prompt === 'unauthorized') return failing(res, 401, 'authentication_error')
      if (body.stream && prompt === 'drop') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(toSse(streamEvents(['Hel']).slice(0, 3)))
      } else if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(toSse(streamEvents(['Hel', 'lo'])))
      } else {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(message('Hello')))
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    hits: (prompt: string) => hits.get(prompt) ?? 0,
    close: async () => {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

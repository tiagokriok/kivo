import { byBiomeOrder } from './events-templates.js'
import type { Manifest } from './manifest.js'
import { toPascalCase } from './render.js'

export const WEBSOCKET_PORT_PATH = 'src/shared/ports/websocket.port.ts'
export const WEBSOCKET_ADAPTER_PATH = 'src/shared/adapters/memory-broadcaster.adapter.ts'
export const WEBSOCKET_ADAPTER_TEST_PATH = 'src/shared/adapters/memory-broadcaster.adapter.test.ts'
export const WEBSOCKET_CLIENT_PATH = 'src/shared/websocket/client.ts'
export const WEBSOCKET_SESSION_PATH = 'src/shared/websocket/session.ts'
export const WEBSOCKET_SESSION_TEST_PATH = 'src/shared/websocket/session.test.ts'
export const WEBSOCKET_SOCKET_PATH = 'src/shared/websocket/socket.ts'
export const WEBSOCKET_REGISTRY_PATH = 'src/websockets.generated.ts'
export const MAX_WEBSOCKET_NAME = 20

export const websocketFilePath = (name: string) => `src/websockets/${name}.ws.ts`
export const websocketTestFilePath = (name: string) => `src/websockets/${name}.ws.test.ts`
export const websocketRoute = (name: string) => `/ws/${name}`

export type WebsocketEntry = Manifest['websockets'][number]

export const websocketsOf = (manifest: Manifest): WebsocketEntry[] => manifest.websockets

const camelCase = (name: string) => {
  const pascal = toPascalCase(name)
  return pascal.charAt(0).toLowerCase() + pascal.slice(1)
}

export const websocketNames = (name: string) => {
  const pascal = toPascalCase(name)
  const camel = camelCase(name)
  return {
    socket: `${camel}Socket`,
    definition: `${camel}SocketDefinition`,
    client: `${pascal}ClientMessage`,
    server: `${pascal}ServerMessage`,
  }
}

export const websocketPort = () => `import type { z } from 'zod'

export type Subscriber<Out = unknown> = {
  send(message: Out): void
}

export type Broadcaster<Out = unknown> = {
  join(room: string, subscriber: Subscriber<Out>): void
  leave(room: string, subscriber: Subscriber<Out>): void
  leaveAll(subscriber: Subscriber<Out>): void
  publish(room: string, message: Out): number
  count(room: string): number
}

export type Socket<Out = unknown> = Subscriber<Out> & {
  readonly id: string
  close(code?: number, reason?: string): void
}

export type SocketContext = {
  env: object
}

export type SocketDefinition<In extends z.ZodType = z.ZodType, Out = unknown> = {
  inbound: In
  onOpen?(socket: Socket<Out>, context: SocketContext): void | Promise<void>
  onMessage(
    message: z.output<In>,
    socket: Socket<Out>,
    context: SocketContext,
  ): void | Promise<void>
  onClose?(socket: Socket<Out>, context: SocketContext): void | Promise<void>
}

export type ErrorFrame = {
  type: 'error'
  code: 'invalid_json' | 'invalid_message' | 'internal_error'
  message: string
  issues?: { path: string; message: string }[]
}
`

export const memoryBroadcasterAdapter =
  () => `import type { Broadcaster, Subscriber } from '../ports/websocket.port'

export function createMemoryBroadcaster<Out = unknown>(): Broadcaster<Out> {
  const rooms = new Map<string, Set<Subscriber<Out>>>()

  const leave = (room: string, subscriber: Subscriber<Out>) => {
    const members = rooms.get(room)
    if (!members) return
    members.delete(subscriber)
    if (members.size === 0) rooms.delete(room)
  }

  return {
    join(room, subscriber) {
      const members = rooms.get(room) ?? new Set<Subscriber<Out>>()
      members.add(subscriber)
      rooms.set(room, members)
    },
    leave,
    leaveAll(subscriber) {
      for (const room of [...rooms.keys()]) leave(room, subscriber)
    },
    publish(room, message) {
      let delivered = 0
      for (const subscriber of [...(rooms.get(room) ?? [])]) {
        try {
          subscriber.send(message)
          delivered++
        } catch {}
      }
      return delivered
    },
    count(room) {
      return rooms.get(room)?.size ?? 0
    },
  }
}
`

export const memoryBroadcasterTestFile = () => `import { describe, expect, it, vi } from 'vitest'
import { createMemoryBroadcaster } from './memory-broadcaster.adapter'

const subscriber = () => ({ send: vi.fn() })

describe('memory broadcaster', () => {
  it('publishes to every subscriber of the room and nobody else', () => {
    const broadcaster = createMemoryBroadcaster<string>()
    const [first, second, outsider] = [subscriber(), subscriber(), subscriber()]
    broadcaster.join('lobby', first)
    broadcaster.join('lobby', second)
    broadcaster.join('other', outsider)

    const delivered = broadcaster.publish('lobby', 'hello')

    expect(delivered).toBe(2)
    expect(first.send).toHaveBeenCalledExactlyOnceWith('hello')
    expect(second.send).toHaveBeenCalledExactlyOnceWith('hello')
    expect(outsider.send).not.toHaveBeenCalled()
  })

  it('stops delivering after leave and leaveAll', () => {
    const broadcaster = createMemoryBroadcaster<string>()
    const [first, second] = [subscriber(), subscriber()]
    broadcaster.join('one', first)
    broadcaster.join('two', first)
    broadcaster.join('one', second)

    broadcaster.leave('one', second)
    broadcaster.leaveAll(first)

    expect(broadcaster.publish('one', 'x')).toBe(0)
    expect(broadcaster.publish('two', 'x')).toBe(0)
    expect(broadcaster.count('one')).toBe(0)
  })

  it('keeps delivering to the rest when one send throws', () => {
    const broadcaster = createMemoryBroadcaster<string>()
    const closed = {
      send: vi.fn(() => {
        throw new Error('closed')
      }),
    }
    const open = subscriber()
    broadcaster.join('lobby', closed)
    broadcaster.join('lobby', open)

    expect(broadcaster.publish('lobby', 'x')).toBe(1)
    expect(broadcaster.publish('lobby', 'y')).toBe(1)

    expect(open.send).toHaveBeenCalledTimes(2)
  })
})
`

export const websocketSessionFile = () => `import type { z } from 'zod'
import type { ErrorFrame, Socket, SocketContext, SocketDefinition } from '../ports/websocket.port'

export type RawSocket = {
  send(data: string): void
  close(code?: number, reason?: string): void
}

export type SocketSession<Out> = {
  socket: Socket<Out>
  open(): Promise<void>
  message(data: unknown): Promise<void>
  close(): Promise<void>
}

export function createSocketSession<In extends z.ZodType, Out>(
  definition: SocketDefinition<In, Out>,
  raw: RawSocket,
  context: SocketContext,
): SocketSession<Out> {
  const socket: Socket<Out> = {
    id: crypto.randomUUID(),
    send: (message) => raw.send(JSON.stringify(message)),
    close: (code, reason) => raw.close(code, reason),
  }

  const sendError = (frame: ErrorFrame) => {
    try {
      raw.send(JSON.stringify(frame))
    } catch {}
  }

  const guard = async (handler: () => void | Promise<void>) => {
    try {
      await handler()
    } catch (error) {
      console.error('websocket handler failed', { socket: socket.id, error })
      sendError({ type: 'error', code: 'internal_error', message: 'internal error' })
    }
  }

  let closed = false

  return {
    socket,
    open: () => guard(() => definition.onOpen?.(socket, context)),
    async close() {
      if (closed) return
      closed = true
      await guard(() => definition.onClose?.(socket, context))
    },
    async message(data) {
      if (closed) return
      if (typeof data !== 'string') {
        sendError({ type: 'error', code: 'invalid_message', message: 'expected a text frame' })
        return
      }
      let json: unknown
      try {
        json = JSON.parse(data)
      } catch {
        sendError({ type: 'error', code: 'invalid_json', message: 'frame is not valid json' })
        return
      }
      const parsed = definition.inbound.safeParse(json)
      if (!parsed.success) {
        sendError({
          type: 'error',
          code: 'invalid_message',
          message: 'frame does not match any known message',
          issues: parsed.error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        })
        return
      }
      await guard(() => definition.onMessage(parsed.data, socket, context))
      if (closed) await guard(() => definition.onClose?.(socket, context))
    },
  }
}
`

export const websocketSessionTestFile = () => `import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createSocketSession } from './session'

const inbound = z.discriminatedUnion('type', [z.object({ type: z.literal('ping') })])

const connect = (onMessage = vi.fn()) => {
  const sent: unknown[] = []
  const session = createSocketSession(
    { inbound, onMessage },
    { send: (data) => void sent.push(JSON.parse(data)), close: vi.fn() },
    { env: {} },
  )
  return { session, sent, onMessage }
}

describe('socket session', () => {
  it('hands a valid frame to the handler', async () => {
    const { session, onMessage } = connect()

    await session.message(JSON.stringify({ type: 'ping' }))

    expect(onMessage).toHaveBeenCalledExactlyOnceWith({ type: 'ping' }, session.socket, { env: {} })
  })

  it('answers malformed frames with a typed error and keeps handling later ones', async () => {
    const { session, sent, onMessage } = connect()

    await session.message('not json')
    await session.message(new ArrayBuffer(1))
    await session.message(JSON.stringify({ type: 'nope' }))
    await session.message(JSON.stringify({ type: 'ping' }))

    expect(sent.map((frame) => (frame as { code: string }).code)).toEqual([
      'invalid_json',
      'invalid_message',
      'invalid_message',
    ])
    expect(onMessage).toHaveBeenCalledOnce()
  })

  it('runs onClose again when a handler finishes after the socket closed', async () => {
    const onClose = vi.fn()
    let release = () => {}
    const onMessage = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        }),
    )
    const sent: unknown[] = []
    const session = createSocketSession(
      { inbound, onMessage, onClose },
      { send: (data) => void sent.push(JSON.parse(data)), close: vi.fn() },
      { env: {} },
    )

    const pending = session.message(JSON.stringify({ type: 'ping' }))
    await session.close()
    release()
    await pending
    await session.message(JSON.stringify({ type: 'ping' }))

    expect(onClose).toHaveBeenCalledTimes(2)
    expect(onMessage).toHaveBeenCalledOnce()
  })

  it('answers a failing handler with an internal error frame', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { session, sent } = connect(
      vi.fn(() => {
        throw new Error('failure')
      }),
    )

    await session.message(JSON.stringify({ type: 'ping' }))

    expect(sent).toEqual([expect.objectContaining({ type: 'error', code: 'internal_error' })])
    error.mockRestore()
  })
})
`

export const websocketSocketFile = () => `import type { WSEvents } from 'hono/ws'
import type { z } from 'zod'
import type { SocketDefinition } from '../ports/websocket.port'
import { upgradeWebSocket } from './client'
import { createSocketSession, type SocketSession } from './session'

export function defineSocket<In extends z.ZodType, Out>(definition: SocketDefinition<In, Out>) {
  return upgradeWebSocket((c) => {
    const context = { env: c.env as object }
    let session: SocketSession<Out> | undefined
    const events: WSEvents = {
      onOpen: (_event, ws) => {
        session ??= createSocketSession(definition, ws, context)
        void session.open()
      },
      onMessage: (event, ws) => {
        session ??= createSocketSession(definition, ws, context)
        void session.message(event.data)
      },
      onClose: () => {
        void session?.close()
      },
    }
    return events
  })
}
`

export const websocketClientFile = (runtime: Manifest['runtime']) =>
  runtime === 'node'
    ? `import { upgradeWebSocket } from '@hono/node-server'
import { WebSocketServer } from 'ws'
import { createMemoryBroadcaster } from '../adapters/memory-broadcaster.adapter'
import type { Broadcaster } from '../ports/websocket.port'

export { upgradeWebSocket }

export const websocketServer = new WebSocketServer({ noServer: true })

let broadcaster: Broadcaster | undefined

export function getBroadcaster<Out = unknown>(_env: object = {}): Broadcaster<Out> {
  broadcaster ??= createMemoryBroadcaster()
  return broadcaster as Broadcaster<Out>
}
`
    : `import { upgradeWebSocket } from 'hono/cloudflare-workers'
import { createMemoryBroadcaster } from '../adapters/memory-broadcaster.adapter'
import type { Broadcaster } from '../ports/websocket.port'

export { upgradeWebSocket }

let broadcaster: Broadcaster | undefined

export function getBroadcaster<Out = unknown>(_env: object = {}): Broadcaster<Out> {
  broadcaster ??= createMemoryBroadcaster()
  return broadcaster as Broadcaster<Out>
}
`

export const websocketRegistryFile = (sockets: WebsocketEntry[]) => {
  const names = [...new Set(sockets.map((socket) => socket.name))].sort(byBiomeOrder)
  const imports = [
    "import type { Hono } from 'hono'",
    "import type { AppEnv } from './env'",
    ...names.map(
      (name) => `import { ${websocketNames(name).socket} } from './websockets/${name}.ws'`,
    ),
  ]
  const routes = names.map(
    (name) => `  app.get('${websocketRoute(name)}', ${websocketNames(name).socket})\n`,
  )
  return `${imports.join('\n')}

export function mountWebSockets<T extends Hono<AppEnv>>(app: T): T {
${routes.join('')}  return app
}
`
}

export const websocketFile = (name: string) => {
  const { socket, definition, client, server } = websocketNames(name)
  return `import { z } from 'zod'
import type { ErrorFrame, SocketDefinition } from '../shared/ports/websocket.port'
import { getBroadcaster } from '../shared/websocket/client'
import { defineSocket } from '../shared/websocket/socket'

const roomSchema = z.string().min(1).max(128)

const clientMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('join'), room: roomSchema }),
  z.object({ type: z.literal('leave'), room: roomSchema }),
  z.object({ type: z.literal('publish'), room: roomSchema, data: z.string() }),
])

export type ${client} = z.infer<typeof clientMessageSchema>

export type ${server} =
  | { type: 'joined'; room: string }
  | { type: 'left'; room: string }
  | { type: 'message'; room: string; data: string }
  | ErrorFrame

type Definition = SocketDefinition<typeof clientMessageSchema, ${server}>

export const ${definition}: Definition = {
  inbound: clientMessageSchema,
  onMessage(message, socket, { env }) {
    const broadcaster = getBroadcaster<${server}>(env)
    switch (message.type) {
      case 'join':
        broadcaster.join(message.room, socket)
        socket.send({ type: 'joined', room: message.room })
        break
      case 'leave':
        broadcaster.leave(message.room, socket)
        socket.send({ type: 'left', room: message.room })
        break
      case 'publish':
        broadcaster.publish(message.room, {
          type: 'message',
          room: message.room,
          data: message.data,
        })
        break
    }
  },
  onClose(socket, { env }) {
    getBroadcaster<${server}>(env).leaveAll(socket)
  },
}

export const ${socket} = defineSocket(${definition})
`
}

export const websocketTestFile = (name: string) => {
  const { definition } = websocketNames(name)
  return `import { describe, expect, it } from 'vitest'
import { getBroadcaster } from '../shared/websocket/client'
import { createSocketSession } from '../shared/websocket/session'
import { ${definition} } from './${name}.ws'

const connect = () => {
  const sent: unknown[] = []
  const session = createSocketSession(
    ${definition},
    { send: (data) => void sent.push(JSON.parse(data)), close: () => {} },
    { env: {} },
  )
  const send = (frame: unknown) => session.message(JSON.stringify(frame))
  return { session, sent, send }
}

describe('${name} websocket', () => {
  it('delivers a published message to every member of the room', async () => {
    const room = crypto.randomUUID()
    const [first, second, outsider] = [connect(), connect(), connect()]
    await first.send({ type: 'join', room })
    await second.send({ type: 'join', room })
    await outsider.send({ type: 'join', room: crypto.randomUUID() })

    await first.send({ type: 'publish', room, data: 'hello' })

    const message = { type: 'message', room, data: 'hello' }
    expect(first.sent).toContainEqual(message)
    expect(second.sent).toContainEqual(message)
    expect(outsider.sent).not.toContainEqual(message)
  })

  it('stops delivering after leave and after close', async () => {
    const room = crypto.randomUUID()
    const [sender, leaver, closer] = [connect(), connect(), connect()]
    for (const client of [sender, leaver, closer]) await client.send({ type: 'join', room })

    await leaver.send({ type: 'leave', room })
    await closer.session.close()
    await sender.send({ type: 'publish', room, data: 'hello' })

    expect(leaver.sent).toEqual([
      { type: 'joined', room },
      { type: 'left', room },
    ])
    expect(closer.sent).toEqual([{ type: 'joined', room }])
  })

  it('answers an invalid frame with a typed error and keeps the connection usable', async () => {
    const room = crypto.randomUUID()
    const client = connect()

    await client.send({ type: 'unknown' })
    await client.send({ type: 'join', room })

    expect(client.sent).toEqual([
      expect.objectContaining({ type: 'error', code: 'invalid_message' }),
      { type: 'joined', room },
    ])
  })

  it('lets app code publish into a room through getBroadcaster', async () => {
    const room = crypto.randomUUID()
    const client = connect()
    await client.send({ type: 'join', room })

    getBroadcaster({}).publish(room, { type: 'message', room, data: 'from-app' })

    expect(client.sent).toContainEqual({ type: 'message', room, data: 'from-app' })
  })
})
`
}

export const websocketFiles = (name: string): Record<string, string> => ({
  [websocketFilePath(name)]: websocketFile(name),
  [websocketTestFilePath(name)]: websocketTestFile(name),
})

export const websocketCapabilityFiles = (manifest: Manifest): Record<string, string> => ({
  [WEBSOCKET_PORT_PATH]: websocketPort(),
  [WEBSOCKET_ADAPTER_PATH]: memoryBroadcasterAdapter(),
  [WEBSOCKET_ADAPTER_TEST_PATH]: memoryBroadcasterTestFile(),
  [WEBSOCKET_CLIENT_PATH]: websocketClientFile(manifest.runtime),
  [WEBSOCKET_SESSION_PATH]: websocketSessionFile(),
  [WEBSOCKET_SESSION_TEST_PATH]: websocketSessionTestFile(),
  [WEBSOCKET_SOCKET_PATH]: websocketSocketFile(),
  [WEBSOCKET_REGISTRY_PATH]: websocketRegistryFile(websocketsOf(manifest)),
})

export const websocketHints = (_packageManager: string, manifest: Manifest) => [
  'websocket: rooms live in memory per process (Node) or per isolate (Workers), they are not shared across instances. Add a socket with: kivo g websocket <name> (served at /ws/<name>)',
  ...(manifest.runtime === 'cloudflare-workers'
    ? [
        'websocket: Workers runs each connection in its own request context and cannot write to a socket owned by another one, so hono rooms only reach the publisher itself. Use them for per-connection protocols, or a Durable Object provider to share rooms',
      ]
    : []),
]

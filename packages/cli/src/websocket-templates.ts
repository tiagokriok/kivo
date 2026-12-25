import { byBiomeOrder } from './events-templates.js'
import type { Manifest } from './manifest.js'
import { ORIGIN_MIDDLEWARE_PATH, originMiddlewareFile } from './origin-templates.js'
import { toPascalCase } from './render.js'
import { tracingAsyncHints } from './telemetry-async-templates.js'
import { tracesWebsocket, websocketTracingHint } from './telemetry-websocket-templates.js'

export const WEBSOCKET_PORT_PATH = 'src/shared/ports/websocket.port.ts'
export const WEBSOCKET_ADAPTER_PATH = 'src/shared/adapters/memory-broadcaster.adapter.ts'
export const WEBSOCKET_ADAPTER_TEST_PATH = 'src/shared/adapters/memory-broadcaster.adapter.test.ts'
export const WEBSOCKET_CLIENT_PATH = 'src/shared/websocket/client.ts'
export const WEBSOCKET_SCOPE_PATH = 'src/shared/websocket/scope.ts'
export const WEBSOCKET_SESSION_PATH = 'src/shared/websocket/session.ts'
export const WEBSOCKET_SESSION_TEST_PATH = 'src/shared/websocket/session.test.ts'
export const WEBSOCKET_SOCKET_PATH = 'src/shared/websocket/socket.ts'
export const WEBSOCKET_REGISTRY_PATH = 'src/websockets.generated.ts'
export const WEBSOCKET_ROOM_PATH = 'src/shared/websocket/room.ts'
export const WEBSOCKET_BINDING = 'WEBSOCKET_ROOMS'
export const WEBSOCKET_ROOM_CLASS = 'WebSocketRooms'
export const WEBSOCKET_LOGGER_PATH = 'src/shared/websocket/logger.ts'
export const WEBSOCKET_USER_HEADER = 'x-kivo-user'
export const MAX_WEBSOCKET_NAME = 20

export const websocketFilePath = (name: string) => `src/websockets/${name}.ws.ts`
export const websocketTestFilePath = (name: string) => `src/websockets/${name}.ws.test.ts`
export const websocketRoute = (name: string) => `/ws/${name}`

export type WebsocketEntry = Manifest['websockets'][number]

export const DURABLE_OBJECTS_PROVIDER = 'durable-objects'

export const isDurableObjects = (manifest: Manifest) =>
  manifest.capabilities.websocket?.provider === DURABLE_OBJECTS_PROVIDER

export const websocketsOf = (manifest: Manifest): WebsocketEntry[] => manifest.websockets

export const hasWebsocketAuth = (manifest: Manifest) => Boolean(manifest.capabilities.auth)

export const websocketLoggerProvider = (manifest: Manifest) => {
  const provider = manifest.capabilities.logger?.provider
  return provider === 'pino' ? 'pino' : provider ? 'console' : undefined
}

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

const websocketPortBase = (auth: boolean) => `import type { z } from 'zod'
${auth ? "import type { AuthUser } from '../auth/auth-user'\n" : ''}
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
  env: object${auth ? '\n  user?: AuthUser' : ''}
}
${auth ? '\nexport type ProtectedSocketContext = SocketContext & { user: AuthUser }\n' : ''}
export type SocketDefinition<
  In extends z.ZodType = z.ZodType,
  Out = unknown,
  Context extends SocketContext = SocketContext,
> = {
  inbound: In
  onOpen?(socket: Socket<Out>, context: Context): void | Promise<void>
  onMessage(message: z.output<In>, socket: Socket<Out>, context: Context): void | Promise<void>
  onClose?(socket: Socket<Out>, context: Context): void | Promise<void>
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

export const websocketScopeFile =
  () => `import type { Broadcaster, Subscriber } from '../ports/websocket.port'

// Rooms belong to one socket: /ws/chat and /ws/account can both have a "lobby" and never meet.
export function scopeBroadcaster<Out>(
  broadcaster: Broadcaster,
  socketName: string,
): Broadcaster<Out> {
  const scoped = (room: string) => \`\${socketName}:\${room}\`
  return {
    join: (room, subscriber) => broadcaster.join(scoped(room), subscriber as Subscriber),
    leave: (room, subscriber) => broadcaster.leave(scoped(room), subscriber as Subscriber),
    leaveAll: (subscriber) => broadcaster.leaveAll(subscriber as Subscriber),
    publish: (room, message) => broadcaster.publish(scoped(room), message),
    count: (room) => broadcaster.count(scoped(room)),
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

export const websocketPort = (durable = false, auth = false) => {
  const base = websocketPortBase(auth)
  if (!durable) return base
  return base
    .replace(
      'publish(room: string, message: Out): number\n  count(room: string): number\n',
      'publish(room: string, message: Out): number | Promise<number>\n  count(room: string): number | Promise<number>\n',
    )
    .replace("'internal_error'", "'internal_error' | 'too_many_rooms'")
}

const websocketSessionBase = (
  logging: boolean,
  tracing: boolean,
) => `${tracing ? "import type { Context } from '@opentelemetry/api'\n" : ''}import type { z } from 'zod'
${logging ? "import type { Logger } from '../ports/logger.port'\n" : ''}import type { ErrorFrame, Socket, SocketContext, SocketDefinition } from '../ports/websocket.port'${tracing ? "\nimport { traceWebsocketMessage, type WebsocketTelemetry } from '../telemetry/websocket'" : ''}

export type RawSocket = {
  send(data: string): void
  close(code?: number, reason?: string): void
}

export type SessionOptions = {
  id?: string${logging || tracing ? '\n  name?: string' : ''}${logging ? '\n  logger?: Logger' : ''}${tracing ? '\n  telemetry?: WebsocketTelemetry\n  parent?: Context\n  waitUntil?: (promise: Promise<unknown>) => void' : ''}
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
  options: SessionOptions = {},
): SocketSession<Out> {
  const socket: Socket<Out> = {
    id: options.id ?? crypto.randomUUID(),
    send: (message) => raw.send(JSON.stringify(message)),
    close: (code, reason) => raw.close(code, reason),
  }
${
  logging
    ? `  const fields = { socket: options.name ?? 'unknown', id: socket.id }
`
    : ''
}
  const sendError = (frame: ErrorFrame) => {
    try {
      raw.send(JSON.stringify(frame))
    } catch {}
  }

  const reject = (frame: ErrorFrame) => {
${logging ? "    options.logger?.warn('websocket message rejected', { ...fields, code: frame.code })\n" : ''}    sendError(frame)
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
    open: () => {
${logging ? "      options.logger?.info('websocket connected', fields)\n" : ''}      return guard(() => definition.onOpen?.(socket, context))
    },
    async close() {
      if (closed) return
      closed = true
${logging ? "      options.logger?.info('websocket disconnected', fields)\n" : ''}      await guard(() => definition.onClose?.(socket, context))
    },
    async message(data) {
      if (closed) return
      if (typeof data !== 'string') {
        reject({ type: 'error', code: 'invalid_message', message: 'expected a text frame' })
        return
      }
      let json: unknown
      try {
        json = JSON.parse(data)
      } catch {
        reject({ type: 'error', code: 'invalid_json', message: 'frame is not valid json' })
        return
      }
      const parsed = definition.inbound.safeParse(json)
      if (!parsed.success) {
        reject({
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
${
  tracing
    ? `      await guard(() =>
        traceWebsocketMessage(
          options.telemetry,
          options.name ?? 'unknown',
          options.parent,
          () => definition.onMessage(parsed.data, socket, context),
          options.waitUntil,
        ),
      )`
    : '      await guard(() => definition.onMessage(parsed.data, socket, context))'
}
      if (closed) await guard(() => definition.onClose?.(socket, context))
    },
  }
}
`

export const websocketSessionFile = (durable = false, logging = false, tracing = false) => {
  const base = websocketSessionBase(logging, tracing)
  if (!durable) return base
  return base
    .replace(
      'export function createSocketSession',
      `export class FrameError extends Error {
  constructor(
    readonly code: ErrorFrame['code'],
    message: string,
  ) {
    super(message)
    this.name = 'FrameError'
  }
}

export function createSocketSession`,
    )
    .replace(
      `      console.error('websocket handler failed', { socket: socket.id, error })
      sendError({ type: 'error', code: 'internal_error', message: 'internal error' })`,
      `      if (error instanceof FrameError) {
        sendError({ type: 'error', code: error.code, message: error.message })
        return
      }
      console.error('websocket handler failed', { socket: socket.id, error })
      sendError({ type: 'error', code: 'internal_error', message: 'internal error' })`,
    )
}

export const websocketSessionTestFile = (
  logging = false,
) => `import { describe, expect, it, vi } from 'vitest'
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
${
  logging
    ? `
  it('logs connect, rejected frames and disconnect with the socket name', async () => {
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const session = createSocketSession(
      { inbound, onMessage: vi.fn() },
      { send: vi.fn(), close: vi.fn() },
      { env: {} },
      { name: 'chat', logger },
    )

    await session.open()
    await session.message('not json')
    await session.close()
    await session.close()

    const fields = { socket: 'chat', id: session.socket.id }
    expect(logger.info.mock.calls).toEqual([
      ['websocket connected', fields],
      ['websocket disconnected', fields],
    ])
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith('websocket message rejected', {
      ...fields,
      code: 'invalid_json',
    })
  })
`
    : ''
}})
`

export const websocketSocketFile = (
  auth = false,
  logging = false,
  tracing = false,
  node = false,
) => `${logging ? "import type { MiddlewareHandler } from 'hono'\n" : ''}import type { WSContext, WSEvents } from 'hono/ws'
import type { z } from 'zod'
import type { SocketDefinition } from '../ports/websocket.port'${tracing ? "\nimport { getTelemetry } from '../telemetry/client'\nimport { activeContext } from '../telemetry/tracing'" : ''}
import { upgradeWebSocket } from './client'
${logging ? "import { socketLogger } from './logger'\n" : ''}import { createSocketSession, type SocketSession } from './session'
${
  logging
    ? `
export function namedSocket(name: string): MiddlewareHandler {
  return async (c, next) => {
    c.set('socketName', name)
    await next()
  }
}
`
    : ''
}
export function defineSocket<In extends z.ZodType, Out>(definition: SocketDefinition<In, Out>) {
  return upgradeWebSocket((c) => {
    const context = { env: c.env as object${auth ? ", user: c.get('user') ?? undefined" : ''} }${
      tracing
        ? `
    const options = {
      name: c.get('socketName'),${logging ? '\n      logger: socketLogger,' : ''}
      telemetry: () => getTelemetry(${node ? '' : 'c.env'}),
      parent: activeContext(),${
        node
          ? ''
          : `
      waitUntil: (promise: Promise<unknown>) => {
        try {
          c.executionCtx.waitUntil(promise)
        } catch {}
      },`
      }
    }`
        : logging
          ? `
    const options = { name: c.get('socketName'), logger: socketLogger }`
          : ''
    }
    let session: SocketSession<Out> | undefined
    let opening: Promise<void> | undefined
    const start = (ws: WSContext) => {
      session ??= createSocketSession(definition, ws, context${logging || tracing ? ', options' : ''})
      opening ??= session.open()
      return { session, opening }
    }
    const events: WSEvents = {
      onOpen: (_event, ws) => {
        void start(ws).opening
      },
      onMessage: (event, ws) => {
        const started = start(ws)
        void started.opening.then(() => started.session.message(event.data))
      },
      onClose: (_event, ws) => {
        const started = start(ws)
        void started.opening.then(() => started.session.close())
      },
    }
    return events
  })
}
`

export const websocketLoggerFile = (provider: 'console' | 'pino') =>
  provider === 'pino'
    ? `import { createPinoLogger } from '../adapters/pino-logger.adapter'

export const socketLogger = createPinoLogger()
`
    : `import { createConsoleLogger } from '../adapters/console-logger.adapter'

export const socketLogger = createConsoleLogger()
`

export const durableClientFile = (auth = false) => `import { z } from 'zod'
import type { Broadcaster } from '../ports/websocket.port'
import type { ${WEBSOCKET_ROOM_CLASS} } from './room'
import { scopeBroadcaster } from './scope'

export const WEBSOCKET_BINDING = '${WEBSOCKET_BINDING}'
${auth ? `export const USER_HEADER = '${WEBSOCKET_USER_HEADER}'\n` : ''}
const namespaceSchema = z.custom<DurableObjectNamespace<${WEBSOCKET_ROOM_CLASS}>>(
  (value) => typeof value === 'object' && value !== null && 'idFromName' in value && 'get' in value,
)

const local = new WeakMap<object, Broadcaster>()

export function registerLocalBroadcaster(env: object, broadcaster: Broadcaster) {
  local.set(env, broadcaster)
}

export function getRoomsStub(env: object) {
  const binding = namespaceSchema.safeParse((env as Record<string, unknown>)[WEBSOCKET_BINDING])
  if (!binding.success) {
    throw new Error(
      \`Durable Object binding "\${WEBSOCKET_BINDING}" not found. Declare it under durable_objects.bindings in wrangler.jsonc\`,
    )
  }
  return binding.data.get(binding.data.idFromName('rooms'))
}

const insideHandlersOnly = () => {
  throw new Error(
    'join, leave and leaveAll work inside socket handlers. Outside them use publish and count',
  )
}

export function getBroadcaster<Out = unknown>(env: object, socketName: string): Broadcaster<Out> {
  const existing = local.get(env)
  if (existing) return scopeBroadcaster(existing, socketName)
  const stub = getRoomsStub(env)
  return scopeBroadcaster(
    {
      join: insideHandlersOnly,
      leave: insideHandlersOnly,
      leaveAll: insideHandlersOnly,
      publish: (room, message) => stub.publish(room, message),
      count: (room) => stub.count(room),
    } as Broadcaster,
    socketName,
  )
}
`

export const durableSocketFile = (
  auth = false,
  tracing = false,
) => `import type { Context } from 'hono'
import type { z } from 'zod'
import type { SocketDefinition } from '../ports/websocket.port'${tracing ? "\nimport { injectUpgradeTrace } from '../telemetry/websocket'" : ''}
import { ${auth ? 'getRoomsStub, USER_HEADER' : 'getRoomsStub'} } from './client'

export function defineSocket<In extends z.ZodType, Out>(_definition: SocketDefinition<In, Out>) {
  return async (c: Context): Promise<Response> => {
    if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') {
      return c.text('expected websocket upgrade', 426)
    }
${
  auth || tracing
    ? `    const request = new Request(c.req.raw)${
        auth
          ? `
    request.headers.delete(USER_HEADER)
    const user = c.get('user')
    if (user) request.headers.set(USER_HEADER, encodeURIComponent(JSON.stringify(user)))`
          : ''
      }${tracing ? '\n    injectUpgradeTrace(request.headers)' : ''}
    return getRoomsStub(c.env).fetch(request)`
    : '    return getRoomsStub(c.env).fetch(c.req.raw)'
}
  }
}
`

export const durableRoomFile = (
  auth = false,
  logging = false,
  tracing = false,
) => `import { DurableObject } from 'cloudflare:workers'
import { z } from 'zod'
import { websocketDefinition } from '../../websockets.generated'
import type { Broadcaster } from '../ports/websocket.port'${
  tracing
    ? `
import { getTelemetry } from '../telemetry/client'
import { extractTraceContext, traceCarrierSchema } from '../telemetry/tracing'
import { upgradeTraceOf } from '../telemetry/websocket'`
    : ''
}
import { ${auth ? 'registerLocalBroadcaster, USER_HEADER' : 'registerLocalBroadcaster'} } from './client'
${logging ? "import { socketLogger } from './logger'\n" : ''}import { createSocketSession, FrameError, type SocketSession } from './session'

${
  auth
    ? `const userSchema = z.object({
  id: z.string(),
  email: z.string().optional(),
  name: z.string().optional(),
})

`
    : ''
}const attachmentSchema = z.object({
  id: z.string(),
  name: z.string(),
  rooms: z.array(z.string()),${auth ? '\n  user: userSchema.optional(),' : ''}${tracing ? '\n  trace: traceCarrierSchema.optional(),' : ''}
})

type Attachment = z.infer<typeof attachmentSchema>

const SOCKET_PREFIX = '/ws/'

export class ${WEBSOCKET_ROOM_CLASS} extends DurableObject<CloudflareBindings> {
  private readonly sessions = new Map<WebSocket, SocketSession<unknown>>()
  private readonly sockets = new WeakMap<object, WebSocket>()
  private readonly broadcaster: Broadcaster
  private readonly handlerEnv: CloudflareBindings

  constructor(ctx: DurableObjectState, env: CloudflareBindings) {
    super(ctx, env)
    this.broadcaster = this.createBroadcaster()
    this.handlerEnv = { ...env }
    registerLocalBroadcaster(this.handlerEnv, this.broadcaster)
  }

  publish(room: string, message: unknown): number | Promise<number> {
    return this.broadcaster.publish(room, message)
  }

  count(room: string): number | Promise<number> {
    return this.broadcaster.count(room)
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('expected websocket upgrade', { status: 426 })
    }
    const { pathname } = new URL(request.url)
    const name = pathname.startsWith(SOCKET_PREFIX)
      ? pathname.slice(SOCKET_PREFIX.length)
      : undefined
    if (!name || !websocketDefinition(name)) {
      return new Response('unknown websocket', { status: 404 })
    }
    const { 0: client, 1: server } = new WebSocketPair()
    this.ctx.acceptWebSocket(server)
${
  tracing
    ? `    this.write(server, {
      id: crypto.randomUUID(),
      name,
      rooms: [],${auth ? '\n      user: this.userOf(request),' : ''}
      trace: upgradeTraceOf(request.headers),
    })`
    : `    this.write(server, { id: crypto.randomUUID(), name, rooms: []${auth ? ', user: this.userOf(request)' : ''} })`
}
    await this.sessionOf(server)?.open()
    return new Response(null, { status: 101, webSocket: client })
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    await this.sessionOf(ws)?.message(message)
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    await this.release(ws)
    try {
      ws.close(code, reason)
    } catch {}
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    await this.release(ws)
    try {
      ws.close(1011, 'websocket error')
    } catch {}
  }

${
  auth
    ? `  private userOf(request: Request) {
    const header = request.headers.get(USER_HEADER)
    if (!header) return undefined
    try {
      const parsed = userSchema.safeParse(JSON.parse(decodeURIComponent(header)))
      return parsed.success ? parsed.data : undefined
    } catch {
      return undefined
    }
  }

`
    : ''
}  private read(ws: WebSocket): Attachment | undefined {
    const parsed = attachmentSchema.safeParse(ws.deserializeAttachment())
    return parsed.success ? parsed.data : undefined
  }

  private write(ws: WebSocket, attachment: Attachment) {
    try {
      ws.serializeAttachment(attachment)
    } catch {
      throw new FrameError('too_many_rooms', 'too many rooms for one connection')
    }
  }

  private restore(ws: WebSocket): SocketSession<unknown> | undefined {
    const existing = this.sessions.get(ws)
    if (existing) return existing
    const attachment = this.read(ws)
    const definition = attachment && websocketDefinition(attachment.name)
    if (!attachment || !definition) return undefined
    const session = createSocketSession(
      definition,
      ws,
      { env: this.handlerEnv${auth ? ', user: attachment.user' : ''} },
      {
        id: attachment.id${logging || tracing ? ',\n        name: attachment.name' : ''}${logging ? ',\n        logger: socketLogger' : ''}${
          tracing
            ? `,
        telemetry: () => getTelemetry(this.env),
        parent: extractTraceContext(attachment.trace),
        waitUntil: (promise) => this.ctx.waitUntil(promise)`
            : ''
        },
      },
    )
    this.sessions.set(ws, session)
    this.sockets.set(session.socket, ws)
    return session
  }

  private sessionOf(ws: WebSocket): SocketSession<unknown> | undefined {
    const session = this.restore(ws)
    if (!session) ws.close(1011, 'unknown websocket')
    return session
  }

  private async release(ws: WebSocket) {
    const session = this.restore(ws)
    this.sessions.delete(ws)
    await session?.close()
  }

  private roomsOf(subscriber: object) {
    const ws = this.sockets.get(subscriber)
    const attachment = ws && this.read(ws)
    return ws && attachment ? { ws, attachment } : undefined
  }

  private createBroadcaster(): Broadcaster {
    const change = (subscriber: object, update: (rooms: string[]) => string[]) => {
      const found = this.roomsOf(subscriber)
      if (!found) return
      this.write(found.ws, { ...found.attachment, rooms: update(found.attachment.rooms) })
    }
    const members = (room: string) =>
      this.ctx.getWebSockets().filter((ws) => this.read(ws)?.rooms.includes(room))
    return {
      join: (room, subscriber) =>
        change(subscriber, (rooms) => (rooms.includes(room) ? rooms : [...rooms, room])),
      leave: (room, subscriber) => change(subscriber, (rooms) => rooms.filter((r) => r !== room)),
      leaveAll: (subscriber) => {
        try {
          change(subscriber, () => [])
        } catch {}
      },
      publish: (room, message) => {
        const data = JSON.stringify(message)
        let delivered = 0
        for (const ws of members(room)) {
          try {
            ws.send(data)
            delivered++
          } catch {}
        }
        return delivered
      },
      count: (room) => members(room).length,
    }
  }
}
`

export const websocketClientFile = (runtime: Manifest['runtime']) =>
  runtime === 'node'
    ? `import { upgradeWebSocket } from '@hono/node-server'
import { WebSocketServer } from 'ws'
import { createMemoryBroadcaster } from '../adapters/memory-broadcaster.adapter'
import type { Broadcaster } from '../ports/websocket.port'
import { scopeBroadcaster } from './scope'

export { upgradeWebSocket }

// ws accepts frames of up to 100 MiB by default. A larger frame closes the connection (1009).
export const MAX_FRAME_BYTES = 1024 * 1024

export const websocketServer = new WebSocketServer({
  noServer: true,
  maxPayload: MAX_FRAME_BYTES,
})

let broadcaster: Broadcaster | undefined

export function getBroadcaster<Out = unknown>(_env: object, socketName: string): Broadcaster<Out> {
  broadcaster ??= createMemoryBroadcaster()
  return scopeBroadcaster(broadcaster, socketName)
}
`
    : `import { upgradeWebSocket } from 'hono/cloudflare-workers'
import { createMemoryBroadcaster } from '../adapters/memory-broadcaster.adapter'
import type { Broadcaster } from '../ports/websocket.port'
import { scopeBroadcaster } from './scope'

export { upgradeWebSocket }

let broadcaster: Broadcaster | undefined

export function getBroadcaster<Out = unknown>(_env: object, socketName: string): Broadcaster<Out> {
  broadcaster ??= createMemoryBroadcaster()
  return scopeBroadcaster(broadcaster, socketName)
}
`

export const websocketRegistryFile = (
  sockets: WebsocketEntry[],
  durable = false,
  logging = false,
  tracing = false,
  auth = false,
) => {
  const named = logging && !durable && !tracing
  const checked = auth && sockets.length > 0
  const guarded = new Set(sockets.filter((socket) => socket.protected).map((socket) => socket.name))
  const names = [...new Set(sockets.map((socket) => socket.name))].sort(byBiomeOrder)
  const imports = [
    "import type { Hono } from 'hono'",
    ...(durable ? ["import type { z } from 'zod'"] : []),
    "import type { AppEnv } from './env'",
    ...(checked ? ["import { sameOriginOnly } from './shared/middleware/origin.middleware'"] : []),
    ...(guarded.size > 0
      ? ["import { requireAuth } from './shared/middleware/require-auth.middleware'"]
      : []),
    ...(durable ? ["import type { SocketDefinition } from './shared/ports/websocket.port'"] : []),
    ...(named ? ["import { namedSocket } from './shared/websocket/socket'"] : []),
    ...(tracing ? ["import { tracedSocket } from './shared/telemetry/websocket'"] : []),
    ...names.map((name) => {
      const { socket, definition } = websocketNames(name)
      return `import { ${durable ? `${socket}, ${definition}` : socket} } from './websockets/${name}.ws'`
    }),
  ]
  const definitions = durable
    ? `
export function websocketDefinition(
  ${names.length > 0 ? 'name' : '_name'}: string,
): SocketDefinition<z.ZodType, unknown> | undefined {
${
  names.length > 0
    ? `  switch (name) {
${names.map((name) => `    case '${name}':\n      return ${websocketNames(name).definition}\n`).join('')}    default:
      return undefined
  }`
    : '  return undefined'
}
}
`
    : ''
  const routes = names.map(
    (name) =>
      `  app.get('${websocketRoute(name)}', ${checked ? 'sameOriginOnly, ' : ''}${guarded.has(name) ? 'requireAuth, ' : ''}${named ? `namedSocket('${name}'), ` : ''}${tracing ? `tracedSocket('${name}'), ` : ''}${websocketNames(name).socket})\n`,
  )
  return `${imports.join('\n')}
${definitions}
export function mountWebSockets<T extends Hono<AppEnv>>(app: T): T {
${routes.join('')}  return app
}
`
}

export const websocketFile = (name: string, guarded = false) => {
  const { socket, definition, client, server } = websocketNames(name)
  return `import { z } from 'zod'
${
  guarded
    ? `import type {
  ErrorFrame,
  ProtectedSocketContext,
  SocketDefinition,
} from '../shared/ports/websocket.port'`
    : "import type { ErrorFrame, SocketDefinition } from '../shared/ports/websocket.port'"
}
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

type Definition = ${
    guarded
      ? `SocketDefinition<
  typeof clientMessageSchema,
  ${server},
  ProtectedSocketContext
>`
      : `SocketDefinition<typeof clientMessageSchema, ${server}>`
  }

export const ${definition}: Definition = {
  inbound: clientMessageSchema,
  onMessage(message, socket, { env }) {
    const broadcaster = getBroadcaster<${server}>(env, '${name}')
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
    getBroadcaster<${server}>(env, '${name}').leaveAll(socket)
  },
}

export const ${socket} = defineSocket(${definition})
`
}

export const websocketTestFile = (name: string, durable = false, guarded = false) => {
  const { definition } = websocketNames(name)
  const user = guarded ? ', user' : ''
  const context = durable ? `{ env${user} }` : `{ env: {}${user} }`
  const env = durable ? 'env' : '{}'
  return `import { describe, expect, it } from 'vitest'
${durable ? "import { createMemoryBroadcaster } from '../shared/adapters/memory-broadcaster.adapter'\n" : ''}import { getBroadcaster${durable ? ', registerLocalBroadcaster' : ''} } from '../shared/websocket/client'
import { createSocketSession } from '../shared/websocket/session'
import { ${definition} } from './${name}.ws'
${guarded ? "\nconst user = { id: 'user_1' }\n" : ''}${durable ? '\nconst env = {}\nregisterLocalBroadcaster(env, createMemoryBroadcaster())\n' : ''}
const connect = () => {
  const sent: unknown[] = []
  const session = createSocketSession(
    ${definition},
    { send: (data) => void sent.push(JSON.parse(data)), close: () => {} },
    ${context},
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

    getBroadcaster(${env}, '${name}').publish(room, {
      type: 'message',
      room,
      data: 'from-app',
    })

    expect(client.sent).toContainEqual({ type: 'message', room, data: 'from-app' })
  })
})
`
}

export const websocketFiles = (
  name: string,
  durable = false,
  guarded = false,
): Record<string, string> => ({
  [websocketFilePath(name)]: websocketFile(name, guarded),
  [websocketTestFilePath(name)]: websocketTestFile(name, durable, guarded),
})

export const websocketCapabilityFiles = (manifest: Manifest): Record<string, string> => {
  const durable = isDurableObjects(manifest)
  const auth = hasWebsocketAuth(manifest)
  const loggerProvider = websocketLoggerProvider(manifest)
  const logging = loggerProvider !== undefined
  const tracing = tracesWebsocket(manifest)
  return {
    [WEBSOCKET_PORT_PATH]: websocketPort(durable, auth),
    [WEBSOCKET_ADAPTER_PATH]: memoryBroadcasterAdapter(),
    [WEBSOCKET_ADAPTER_TEST_PATH]: memoryBroadcasterTestFile(),
    [WEBSOCKET_CLIENT_PATH]: durable
      ? durableClientFile(auth)
      : websocketClientFile(manifest.runtime),
    [WEBSOCKET_SCOPE_PATH]: websocketScopeFile(),
    [WEBSOCKET_SESSION_PATH]: websocketSessionFile(durable, logging, tracing),
    [WEBSOCKET_SESSION_TEST_PATH]: websocketSessionTestFile(logging),
    [WEBSOCKET_SOCKET_PATH]: durable
      ? durableSocketFile(auth, tracing)
      : websocketSocketFile(auth, logging, tracing, manifest.runtime === 'node'),
    [WEBSOCKET_REGISTRY_PATH]: websocketRegistryFile(
      websocketsOf(manifest),
      durable,
      logging,
      tracing,
      auth,
    ),
    ...(auth ? { [ORIGIN_MIDDLEWARE_PATH]: originMiddlewareFile(manifest.runtime) } : {}),
    ...(durable ? { [WEBSOCKET_ROOM_PATH]: durableRoomFile(auth, logging, tracing) } : {}),
    ...(loggerProvider ? { [WEBSOCKET_LOGGER_PATH]: websocketLoggerFile(loggerProvider) } : {}),
  }
}

export const durableObjectsHints = () => [
  `wrangler.jsonc: REQUIRED, add "durable_objects": { "bindings": [{ "name": "${WEBSOCKET_BINDING}", "class_name": "${WEBSOCKET_ROOM_CLASS}" }] } and append { "tag": "<next tag>", "new_sqlite_classes": ["${WEBSOCKET_ROOM_CLASS}"] } to "migrations" (create the array with tag "v1" if you have none), then run cf-typegen. The CLI does not edit wrangler.jsonc and without both the Worker fails to deploy or start`,
  `websocket: one Durable Object (${WEBSOCKET_ROOM_CLASS}, Hibernation API) holds every connection and room, so rooms are shared across isolates and the object can sleep between messages. All connections of the app live in that single instance, which is a throughput ceiling (one object serves at most roughly a thousand requests per second). Socket handlers run inside it; routes, jobs and listeners reach it through getBroadcaster(env), where publish and count return a Promise and join, leave and leaveAll only work inside handlers. A connection can join only as many rooms as fit in its ~2 KiB serialized attachment (about a dozen long names, fewer with a long user name or email); a join past that answers a too_many_rooms error frame. Add a socket with: kivo g websocket <name> (served at /ws/<name>)`,
]

const websocketCrossHints = (manifest: Manifest) => [
  ...(tracesWebsocket(manifest)
    ? [websocketTracingHint(manifest), ...tracingAsyncHints(manifest)]
    : []),
  hasWebsocketAuth(manifest)
    ? 'websocket: auth is installed. kivo g websocket <name> --protected answers 401 to an upgrade without a valid bearer and hands the AuthUser to handlers as context.user'
    : 'websocket: sockets are open. Run kivo add auth, then kivo g websocket <name> --protected, to require a bearer on the upgrade',
  ...(websocketLoggerProvider(manifest)
    ? ['websocket: connect, disconnect and rejected frames are logged with the socket name']
    : []),
]

export const websocketHints = (_packageManager: string, manifest: Manifest) => [
  ...(isDurableObjects(manifest) ? durableObjectsHints() : websocketHonoHints(manifest)),
  ...websocketCrossHints(manifest),
]

const websocketHonoHints = (manifest: Manifest) => [
  'websocket: rooms live in memory per process (Node) or per isolate (Workers), they are not shared across instances. Add a socket with: kivo g websocket <name> (served at /ws/<name>)',
  ...(manifest.runtime === 'cloudflare-workers'
    ? [
        'websocket: Workers runs each connection in its own request context and cannot write to a socket owned by another one, so hono rooms only reach the publisher itself. Use them for per-connection protocols, or a Durable Object provider to share rooms. Workers never delivers the open event to hono, so onOpen (and the connect log) runs on the first frame or on close',
      ]
    : []),
]

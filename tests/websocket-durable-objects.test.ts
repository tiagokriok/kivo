import { execFile } from 'node:child_process'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it, vi } from 'vitest'
import { capabilities } from '../packages/cli/src/capabilities.js'
import type { Manifest } from '../packages/cli/src/manifest.js'
import { renderManifestFiles } from '../packages/cli/src/render.js'
import {
  WEBSOCKET_CLIENT_PATH,
  WEBSOCKET_PORT_PATH,
  WEBSOCKET_REGISTRY_PATH,
  WEBSOCKET_ROOM_PATH,
  WEBSOCKET_SESSION_PATH,
  WEBSOCKET_SOCKET_PATH,
  websocketFiles,
} from '../packages/cli/src/websocket-templates.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const run = promisify(execFile)
const makeTempDir = useTempDirs()
const biome = join(import.meta.dirname, '../node_modules/.bin/biome')
const HANDLERS = 'src/handlers.generated.ts'
const ENTRY = 'src/index.ts'
const SOCKET = 'src/websockets/chat.ws.ts'

const manifestFor = (
  provider: string,
  names: string[] = [],
  runtime: Manifest['runtime'] = 'cloudflare-workers',
): Manifest => ({
  version: 1,
  runtime,
  validation: 'zod',
  modules: {},
  capabilities: { websocket: { provider } },
  jobs: [],
  schedules: [],
  listeners: [],
  httpClients: [],
  websockets: names.map((name) => ({ name })),
  mcpTools: [],
  files: {},
})

const biomeConfig = JSON.stringify({
  formatter: { indentStyle: 'space', indentWidth: 2, lineWidth: 100 },
  javascript: { formatter: { quoteStyle: 'single', semicolons: 'asNeeded' } },
  linter: { enabled: false },
  assist: { actions: { source: { organizeImports: 'on' } } },
})

async function makeProject(...flags: string[]) {
  const cwd = await makeTempDir()
  await runCli(['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', ...flags], {
    cwd,
  })
  return join(cwd, 'my-api')
}

const kivo = (root: string, ...args: string[]) => runCli(['kivo', ...args], { cwd: root })
const exists = (root: string, path: string) =>
  access(join(root, path)).then(
    () => true,
    () => false,
  )
const read = (root: string, path: string) => readFile(join(root, path), 'utf8')
const readManifest = async (root: string) => JSON.parse(await read(root, '.kivo/manifest.json'))

describe('websocket durable-objects capability', () => {
  const provider = capabilities.websocket?.providers['durable-objects']

  it('is a workers-only provider that suggests hono on node', () => {
    expect(provider?.runtimes).toEqual(['cloudflare-workers'])
    expect(provider?.runtimeAlternative).toEqual({ node: 'hono' })
  })

  it('contributes the room class export', () => {
    expect(provider?.entryExports?.(manifestFor('durable-objects')).length).toBeGreaterThan(0)
    expect(capabilities.websocket?.providers.hono?.entryExports).toBeUndefined()
  })

  it('renders the room object and exports it from the managed entry only with this provider', () => {
    const durable = renderManifestFiles(manifestFor('durable-objects', ['chat']))
    const hono = renderManifestFiles(manifestFor('hono', ['chat']))

    expect(Object.keys(durable)).toEqual(
      expect.arrayContaining([
        WEBSOCKET_ROOM_PATH,
        WEBSOCKET_CLIENT_PATH,
        WEBSOCKET_SOCKET_PATH,
        WEBSOCKET_PORT_PATH,
        WEBSOCKET_SESSION_PATH,
        WEBSOCKET_REGISTRY_PATH,
      ]),
    )
    expect(Object.keys(hono)).not.toContain(WEBSOCKET_ROOM_PATH)
    expect(durable[HANDLERS]).not.toBe(hono[HANDLERS])
    expect(durable[ENTRY]).not.toBe(hono[ENTRY])
  })

  it.each([[[]], [['chat', 'order-feed']]] as const)(
    'rendered files are byte-identical to biome format: %j',
    async (names) => {
      const dir = await makeTempDir()
      await writeFile(join(dir, 'biome.json'), biomeConfig)
      const files = renderManifestFiles(manifestFor('durable-objects', [...names]))
      const paths = [
        WEBSOCKET_ROOM_PATH,
        WEBSOCKET_CLIENT_PATH,
        WEBSOCKET_SOCKET_PATH,
        WEBSOCKET_PORT_PATH,
        WEBSOCKET_SESSION_PATH,
        WEBSOCKET_REGISTRY_PATH,
        HANDLERS,
        ENTRY,
      ]
      const written: string[] = []
      for (const [index, path] of paths.entries()) {
        const file = join(dir, `${index}.ts`)
        await writeFile(file, files[path] as string)
        written.push(file)
      }

      await expect(run(biome, ['check', '--config-path', dir, ...written])).resolves.toBeDefined()
    },
  )
})

describe('kivo add websocket --provider durable-objects', () => {
  it('installs on workers with a REQUIRED binding and migration hint', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'add', 'websocket', '--provider', 'durable-objects')

    expect(result.code, result.stderr).toBe(0)
    expect((await readManifest(root)).capabilities.websocket.provider).toBe('durable-objects')
    expect(await exists(root, WEBSOCKET_ROOM_PATH)).toBe(true)
    expect(result.stdout + result.stderr).toMatch(/wrangler\.jsonc: REQUIRED.*durable_objects/)
    expect(result.stdout + result.stderr).toMatch(/migrations/)
  })

  it('is refused on node', async () => {
    const root = await makeProject('--runtime', 'node')

    const result = await kivo(root, 'add', 'websocket', '--provider', 'durable-objects')

    expect(result.code).not.toBe(0)
    expect(await exists(root, WEBSOCKET_ROOM_PATH)).toBe(false)
  })

  it('swaps with hono keeping the generated sockets untouched, both ways', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'websocket', '--provider', 'hono')
    await kivo(root, 'g', 'websocket', 'chat')
    const socket = await read(root, SOCKET)
    const handlersBefore = await read(root, HANDLERS)
    const entryBefore = await read(root, ENTRY)

    const toDurable = await kivo(root, 'add', 'websocket', '--provider', 'durable-objects')

    expect(toDurable.code, toDurable.stderr).toBe(0)
    expect(await read(root, SOCKET)).toBe(socket)
    expect(await exists(root, WEBSOCKET_ROOM_PATH)).toBe(true)
    expect(await read(root, HANDLERS)).not.toBe(handlersBefore)

    const toHono = await kivo(root, 'add', 'websocket', '--provider', 'hono')

    expect(toHono.code, toHono.stderr).toBe(0)
    expect(await read(root, SOCKET)).toBe(socket)
    expect(await exists(root, WEBSOCKET_ROOM_PATH)).toBe(false)
    expect(await read(root, HANDLERS)).toBe(handlersBefore)
    expect(await read(root, ENTRY)).toBe(entryBefore)
  })

  it('re-renders unedited socket tests on swap and keeps edited ones with a hint', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'websocket', '--provider', 'hono')
    await kivo(root, 'g', 'websocket', 'chat')
    await kivo(root, 'g', 'websocket', 'feed')
    const portBefore = await read(root, WEBSOCKET_PORT_PATH)
    const chatTest = await read(root, 'src/websockets/chat.ws.test.ts')
    const feedTest = `${await read(root, 'src/websockets/feed.ws.test.ts')}\n// mine\n`
    await writeFile(join(root, 'src/websockets/feed.ws.test.ts'), feedTest)

    const toDurable = await kivo(root, 'add', 'websocket', '--provider', 'durable-objects')

    expect(toDurable.code, toDurable.stderr).toBe(0)
    expect(await read(root, 'src/websockets/chat.ws.test.ts')).not.toBe(chatTest)
    expect(await read(root, 'src/websockets/feed.ws.test.ts')).toBe(feedTest)
    expect(toDurable.stdout + toDurable.stderr).toContain('feed.ws.test.ts')
    expect(await read(root, WEBSOCKET_PORT_PATH)).not.toBe(portBefore)

    await kivo(root, 'add', 'websocket', '--provider', 'hono')

    expect(await read(root, 'src/websockets/chat.ws.test.ts')).toBe(chatTest)
    expect(await read(root, WEBSOCKET_PORT_PATH)).toBe(portBefore)
  })

  it('generates sockets added after installing', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'websocket', '--provider', 'durable-objects')

    const result = await kivo(root, 'g', 'websocket', 'chat')

    expect(result.code, result.stderr).toBe(0)
    expect(await exists(root, SOCKET)).toBe(true)
  })

  it('reinstalling changes nothing', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'websocket', '--provider', 'durable-objects')
    await kivo(root, 'g', 'websocket', 'chat')

    const result = await kivo(root, 'add', 'websocket', '--provider', 'durable-objects')

    expect(result.code).toBe(0)
    expect(result.stdout).not.toMatch(/^(create|update|delete) /m)
  })

  it('set runtime node warns and suggests hono', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'websocket', '--provider', 'durable-objects')

    const result = await kivo(root, 'set', 'runtime', 'node', '--dry-run')

    expect(result.stderr + result.stdout).toContain(
      'websocket provider "durable-objects" does not support node. Switch with: kivo add websocket --provider hono',
    )
  })
})

type Frame = Record<string, unknown>

class FakeSocket {
  sent: Frame[] = []
  closed: { code?: number; reason?: string } | undefined
  constructor(
    private attachment: unknown,
    private readonly limit = 2048,
  ) {}
  send(data: string) {
    if (this.closed) throw new Error('closed')
    this.sent.push(JSON.parse(data))
  }
  close(code?: number, reason?: string) {
    this.closed = { code, reason }
  }
  deserializeAttachment() {
    return this.attachment
  }
  serializeAttachment(value: unknown) {
    if (JSON.stringify(value).length > this.limit) throw new Error('attachment too large')
    this.attachment = value
  }
}

const cloudflareWorkersStub = `export class DurableObject {
  constructor(ctx, env) {
    this.ctx = ctx
    this.env = env
  }
}
`

async function loadRoom() {
  const dir = await makeTempDir()
  const files = {
    ...renderManifestFiles(manifestFor('durable-objects', ['chat'])),
    ...websocketFiles('chat', true),
  }
  for (const [path, contents] of Object.entries(files)) {
    if (!path.includes('websocket') || path.endsWith('.test.ts')) continue
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(
      join(dir, path),
      contents.replace("'cloudflare:workers'", "'./cloudflare-workers-stub'"),
    )
  }
  await writeFile(
    join(dir, WEBSOCKET_ROOM_PATH.replace('room.ts', 'cloudflare-workers-stub.js')),
    cloudflareWorkersStub,
  )
  const room = await import(join(dir, WEBSOCKET_ROOM_PATH))
  return room.WebSocketRooms as new (
    ctx: unknown,
    env: object,
  ) => {
    publish(room: string, message: unknown): number
    count(room: string): number
    webSocketMessage(ws: FakeSocket, message: string | ArrayBuffer): Promise<void>
    webSocketClose(ws: FakeSocket, code: number, reason: string): Promise<void>
    webSocketError(ws: FakeSocket): Promise<void>
  }
}

const attachmentFor = (id: string, rooms: string[], name = 'chat') => ({
  id,
  name,
  rooms: rooms.map((room) => `${name}:${room}`),
})

const wake = async (sockets: FakeSocket[]) => {
  const Room = await loadRoom()
  const ctx = { getWebSockets: () => sockets.filter((socket) => !socket.closed) }
  return new Room(ctx, {})
}

const frame = (value: unknown) => JSON.stringify(value)
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('WebSocketRooms after hibernation', () => {
  it('serves rooms from the attachments before any session exists', async () => {
    const [alice, bob, carol] = [
      new FakeSocket(attachmentFor('a', ['lobby'])),
      new FakeSocket(attachmentFor('b', ['lobby', 'other'])),
      new FakeSocket(attachmentFor('c', ['other'])),
    ]
    const room = await wake([alice, bob, carol])

    expect(room.count('chat:lobby')).toBe(2)
    expect(room.publish('chat:lobby', { type: 'message', room: 'lobby', data: 'hi' })).toBe(2)

    const message = { type: 'message', room: 'lobby', data: 'hi' }
    expect(alice.sent).toEqual([message])
    expect(bob.sent).toEqual([message])
    expect(carol.sent).toEqual([])
  })

  it('rebuilds the session on the first frame, keeping the id and the rooms', async () => {
    const [alice, bob] = [
      new FakeSocket(attachmentFor('a', ['lobby'])),
      new FakeSocket(attachmentFor('b', [])),
    ]
    const room = await wake([alice, bob])

    await room.webSocketMessage(bob, frame({ type: 'join', room: 'lobby' }))
    await room.webSocketMessage(alice, frame({ type: 'publish', room: 'lobby', data: 'hello' }))

    expect(bob.sent).toEqual([
      { type: 'joined', room: 'lobby' },
      { type: 'message', room: 'lobby', data: 'hello' },
    ])
    expect(alice.sent).toEqual([{ type: 'message', room: 'lobby', data: 'hello' }])
    expect(alice.deserializeAttachment()).toEqual(attachmentFor('a', ['lobby']))
    expect(bob.deserializeAttachment()).toEqual(attachmentFor('b', ['lobby']))
  })

  it('leaves the rooms of a restored socket on close and completes the close', async () => {
    const [alice, bob] = [
      new FakeSocket(attachmentFor('a', ['lobby'])),
      new FakeSocket(attachmentFor('b', ['lobby'])),
    ]
    const room = await wake([alice, bob])

    await room.webSocketClose(alice, 1000, 'bye')

    expect(alice.closed).toEqual({ code: 1000, reason: 'bye' })
    expect(room.count('chat:lobby')).toBe(1)
    expect(room.publish('chat:lobby', { type: 'message', room: 'lobby', data: 'x' })).toBe(1)
    expect(alice.sent).toEqual([])
  })

  it('closes a socket on error and one whose attachment is unusable', async () => {
    const [broken, orphan, stale] = [
      new FakeSocket(attachmentFor('a', ['lobby'])),
      new FakeSocket('garbage'),
      new FakeSocket(attachmentFor('c', [], 'gone')),
    ]
    const room = await wake([broken, orphan, stale])

    await room.webSocketError(broken)
    await room.webSocketMessage(orphan, frame({ type: 'join', room: 'lobby' }))
    await room.webSocketMessage(stale, frame({ type: 'join', room: 'lobby' }))
    await room.webSocketClose(orphan, 1000, '')
    await settle()

    expect(broken.closed?.code).toBe(1011)
    expect(orphan.closed?.code).toBe(1000)
    expect(stale.closed?.code).toBe(1011)
    expect(orphan.sent).toEqual([])
  })

  it('answers a join past the attachment limit with too_many_rooms and keeps the socket', async () => {
    const alice = new FakeSocket(attachmentFor('a', []), 120)
    const room = await wake([alice])
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    await room.webSocketMessage(alice, frame({ type: 'join', room: 'x'.repeat(100) }))
    await room.webSocketMessage(alice, frame({ type: 'join', room: 'y'.repeat(100) }))
    await room.webSocketMessage(alice, frame({ type: 'join', room: 'z' }))

    expect(alice.sent.map((sent) => sent.code ?? sent.type)).toEqual([
      'too_many_rooms',
      'too_many_rooms',
      'joined',
    ])
    expect(alice.closed).toBeUndefined()
    expect(error.mock.calls).toEqual([])
    error.mockRestore()
  })
})

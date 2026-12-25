import { execFile } from 'node:child_process'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it, vi } from 'vitest'
import { capabilities } from '../packages/cli/src/capabilities.js'
import type { Manifest } from '../packages/cli/src/manifest.js'
import { renderManifestFiles } from '../packages/cli/src/render.js'
import {
  WEBSOCKET_ADAPTER_PATH,
  WEBSOCKET_ADAPTER_TEST_PATH,
  WEBSOCKET_CLIENT_PATH,
  WEBSOCKET_PORT_PATH,
  WEBSOCKET_REGISTRY_PATH,
  WEBSOCKET_SESSION_PATH,
  WEBSOCKET_SESSION_TEST_PATH,
  WEBSOCKET_SOCKET_PATH,
  websocketFiles,
  websocketsOf,
} from '../packages/cli/src/websocket-templates.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const run = promisify(execFile)
const makeTempDir = useTempDirs()
const biome = join(import.meta.dirname, '../node_modules/.bin/biome')

const STATIC_PATHS = [
  WEBSOCKET_PORT_PATH,
  WEBSOCKET_ADAPTER_PATH,
  WEBSOCKET_ADAPTER_TEST_PATH,
  WEBSOCKET_CLIENT_PATH,
  WEBSOCKET_SESSION_PATH,
  WEBSOCKET_SESSION_TEST_PATH,
  WEBSOCKET_SOCKET_PATH,
  WEBSOCKET_REGISTRY_PATH,
]
const SOCKET = 'src/websockets/chat.ws.ts'
const SOCKET_TEST = 'src/websockets/chat.ws.test.ts'

const manifestFor = (
  runtime: Manifest['runtime'],
  names: string[] = [],
  installed = true,
): Manifest => ({
  version: 1,
  runtime,
  validation: 'zod',
  modules: {},
  capabilities: installed ? { websocket: { provider: 'hono' } } : {},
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
const read = (root: string, path: string) => readFile(join(root, path), 'utf8')
const readManifest = async (root: string) => JSON.parse(await read(root, '.kivo/manifest.json'))

const websocketPaths = (files: Record<string, string>) =>
  Object.keys(files).filter(
    (path) =>
      path === WEBSOCKET_REGISTRY_PATH ||
      path.includes('websocket') ||
      path.startsWith('src/websockets/') ||
      path.includes('broadcaster'),
  )

describe('websocket capability', () => {
  it('is registered with a hono provider for both runtimes', () => {
    expect(capabilities.websocket?.providers.hono?.runtimes).toEqual(['cloudflare-workers', 'node'])
  })

  it('needs ws and its types only on node', () => {
    const provider = capabilities.websocket?.providers.hono

    expect(provider?.runtimeDependencies?.node?.[0]).toMatch(/^ws@\d/)
    expect(provider?.runtimeDevDependencies?.node?.[0]).toMatch(/^@types\/ws@\d/)
    expect(provider?.runtimeDependencies?.['cloudflare-workers']).toBeUndefined()
  })

  it('renders its files when installed and nothing otherwise', () => {
    const installed = renderManifestFiles(manifestFor('node'))
    const absent = renderManifestFiles(manifestFor('node', [], false))

    expect(Object.keys(installed)).toEqual(expect.arrayContaining(STATIC_PATHS))
    for (const path of STATIC_PATHS) expect(Object.keys(absent)).not.toContain(path)
  })

  it('does not own the per-socket files in the capability render', () => {
    const files = renderManifestFiles(manifestFor('node', ['chat']))

    expect(Object.keys(files)).not.toContain(SOCKET)
    expect(Object.keys(files)).not.toContain(SOCKET_TEST)
  })

  it('reads the sockets from the manifest', () => {
    expect(websocketsOf(manifestFor('node', ['chat', 'feed']))).toEqual([
      { name: 'chat' },
      { name: 'feed' },
    ])
  })

  it.each([
    ['cloudflare-workers', []],
    ['node', []],
    ['cloudflare-workers', ['chat', 'order-feed']],
    ['node', ['chat', 'order-feed', 'a1', 'a-1', 'a10', 'a2']],
    ['node', ['a-very-long-socket-n']],
    ['cloudflare-workers', ['a-very-long-socket-n']],
  ] as const)(
    'rendered files are byte-identical to biome format: %s %j',
    async (runtime, names) => {
      const dir = await makeTempDir()
      await writeFile(join(dir, 'biome.json'), biomeConfig)
      const files = {
        ...renderManifestFiles(manifestFor(runtime, [...names])),
        ...Object.assign({}, ...names.map((name) => websocketFiles(name))),
      }
      const written: string[] = []
      for (const [index, path] of websocketPaths(files).entries()) {
        const file = join(dir, `${index}.ts`)
        await writeFile(file, files[path] as string)
        written.push(file)
      }

      expect(written.length).toBeGreaterThan(0)
      await expect(run(biome, ['check', '--config-path', dir, ...written])).resolves.toBeDefined()
    },
  )
})

type Frame = Record<string, unknown>
type Fake = { send: (data: string) => void; close: () => void; sent: Frame[]; closed: boolean }
type Events = {
  onOpen(event: Event, ws: Fake): void
  onMessage(event: { data: unknown }, ws: Fake): void
  onClose(event: Event, ws: Fake): void
}

const fakeSocket = (): Fake => {
  const fake: Fake = {
    sent: [],
    closed: false,
    send: (data) => {
      if (fake.closed) throw new Error('closed')
      fake.sent.push(JSON.parse(data))
    },
    close: () => {
      fake.closed = true
    },
  }
  return fake
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

async function loadGenerated(names: string[]) {
  const dir = await makeTempDir()
  const files = {
    ...renderManifestFiles(manifestFor('cloudflare-workers', names)),
    ...Object.assign({}, ...names.map((name) => websocketFiles(name))),
  }
  const stubClient = `import { createMemoryBroadcaster } from '../adapters/memory-broadcaster.adapter'
import { scopeBroadcaster } from './scope'

export const upgradeWebSocket = (factory: unknown) => factory

const broadcaster = createMemoryBroadcaster()

export function getBroadcaster(_env: object, socketName: string) {
  return scopeBroadcaster(broadcaster, socketName)
}
`
  for (const path of websocketPaths(files)) {
    if (path.endsWith('.test.ts')) continue
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(
      join(dir, path),
      path === WEBSOCKET_CLIENT_PATH ? stubClient : (files[path] as string),
    )
  }
  const { createMemoryBroadcaster } = await import(join(dir, WEBSOCKET_ADAPTER_PATH))
  const { createSocketSession } = await import(join(dir, WEBSOCKET_SESSION_PATH))
  const { getBroadcaster } = await import(join(dir, WEBSOCKET_CLIENT_PATH))
  const chat = names.includes('chat') ? await import(join(dir, SOCKET)) : undefined
  return { createMemoryBroadcaster, createSocketSession, getBroadcaster, chat }
}

describe('memory broadcaster', () => {
  const subscriber = () => ({ send: vi.fn() })

  it('publishes to every subscriber of the room only', async () => {
    const { createMemoryBroadcaster } = await loadGenerated([])
    const broadcaster = createMemoryBroadcaster()
    const [a, b, outsider] = [subscriber(), subscriber(), subscriber()]
    broadcaster.join('lobby', a)
    broadcaster.join('lobby', b)
    broadcaster.join('other', outsider)

    const delivered = broadcaster.publish('lobby', { hello: 1 })

    expect(delivered).toBe(2)
    expect(a.send).toHaveBeenCalledExactlyOnceWith({ hello: 1 })
    expect(b.send).toHaveBeenCalledExactlyOnceWith({ hello: 1 })
    expect(outsider.send).not.toHaveBeenCalled()
  })

  it('stops delivering after leave and leaveAll and drops empty rooms', async () => {
    const { createMemoryBroadcaster } = await loadGenerated([])
    const broadcaster = createMemoryBroadcaster()
    const [a, b] = [subscriber(), subscriber()]
    broadcaster.join('one', a)
    broadcaster.join('two', a)
    broadcaster.join('one', b)

    broadcaster.leave('one', b)
    broadcaster.leaveAll(a)

    expect(broadcaster.publish('one', 1)).toBe(0)
    expect(broadcaster.publish('two', 1)).toBe(0)
    expect(broadcaster.count('one')).toBe(0)
    expect(a.send).not.toHaveBeenCalled()
  })

  it('joining twice delivers once', async () => {
    const { createMemoryBroadcaster } = await loadGenerated([])
    const broadcaster = createMemoryBroadcaster()
    const a = subscriber()
    broadcaster.join('lobby', a)
    broadcaster.join('lobby', a)

    broadcaster.publish('lobby', 'x')

    expect(a.send).toHaveBeenCalledOnce()
  })

  it('keeps delivering to the rest when one send throws', async () => {
    const { createMemoryBroadcaster } = await loadGenerated([])
    const broadcaster = createMemoryBroadcaster()
    const failing = {
      send: vi.fn(() => {
        throw new Error('closed')
      }),
    }
    const alive = subscriber()
    broadcaster.join('lobby', failing)
    broadcaster.join('lobby', alive)

    expect(broadcaster.publish('lobby', 'x')).toBe(1)

    expect(alive.send).toHaveBeenCalledOnce()
  })

  it('publishing to an unknown room delivers to nobody', async () => {
    const { createMemoryBroadcaster } = await loadGenerated([])

    expect(createMemoryBroadcaster().publish('nobody', 1)).toBe(0)
  })
})

describe('socket session', () => {
  const definition = (onMessage: (...args: never[]) => unknown = vi.fn()) => ({
    inbound: {
      safeParse: (value: unknown) =>
        typeof value === 'object' && value !== null && 'ok' in value
          ? { success: true as const, data: value }
          : {
              success: false as const,
              error: { issues: [{ path: ['ok'], message: 'Required' }] },
            },
    },
    onMessage,
  })

  it('answers non json and non text frames with a typed error and stays open', async () => {
    const { createSocketSession } = await loadGenerated([])
    const ws = fakeSocket()
    const onMessage = vi.fn()
    const session = createSocketSession(definition(onMessage), ws, { env: {} })

    await session.message('not json')
    await session.message(new ArrayBuffer(2))

    expect(ws.sent.map((frame) => [frame.type, frame.code])).toEqual([
      ['error', 'invalid_json'],
      ['error', 'invalid_message'],
    ])
    expect(ws.closed).toBe(false)
    expect(onMessage).not.toHaveBeenCalled()
  })

  it('answers a schema violation with issues and keeps handling later frames', async () => {
    const { createSocketSession } = await loadGenerated([])
    const ws = fakeSocket()
    const onMessage = vi.fn()
    const session = createSocketSession(definition(onMessage), ws, { env: {} })

    await session.message(JSON.stringify({ nope: true }))
    await session.message(JSON.stringify({ ok: 1 }))

    expect(ws.sent).toEqual([
      {
        type: 'error',
        code: 'invalid_message',
        message: expect.any(String),
        issues: [{ path: 'ok', message: 'Required' }],
      },
    ])
    expect(onMessage).toHaveBeenCalledExactlyOnceWith({ ok: 1 }, expect.anything(), { env: {} })
  })

  it('turns a throwing handler into an internal_error frame without closing', async () => {
    const { createSocketSession } = await loadGenerated([])
    const ws = fakeSocket()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const session = createSocketSession(
      definition(() => {
        throw new Error('boom')
      }),
      ws,
      { env: {} },
    )

    await session.message(JSON.stringify({ ok: 1 }))

    expect(ws.sent.map((frame) => frame.code)).toEqual(['internal_error'])
    expect(ws.closed).toBe(false)
    error.mockRestore()
  })

  it('cleans up again when an async handler finishes after the socket closed', async () => {
    const { createSocketSession } = await loadGenerated([])
    const onClose = vi.fn()
    let release = () => {}
    const onMessage = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        }),
    )
    const session = createSocketSession({ ...definition(onMessage), onClose }, fakeSocket(), {
      env: {},
    })

    const pending = session.message(JSON.stringify({ ok: 1 }))
    await session.close()
    release()
    await pending
    await session.message(JSON.stringify({ ok: 1 }))

    expect(onClose).toHaveBeenCalledTimes(2)
    expect(onMessage).toHaveBeenCalledOnce()
  })

  it('gives each session its own socket with a unique id that sends json', async () => {
    const { createSocketSession } = await loadGenerated([])
    const [first, second] = [fakeSocket(), fakeSocket()]
    const a = createSocketSession(definition(), first, { env: {} })
    const b = createSocketSession(definition(), second, { env: {} })

    a.socket.send({ type: 'ping' })

    expect(a.socket.id).not.toBe(b.socket.id)
    expect(first.sent).toEqual([{ type: 'ping' }])
    expect(second.sent).toEqual([])
  })
})

describe('generated socket handler', () => {
  const connect = (chat: { chatSocket: (c: { env: object }) => Events }) => {
    const ws = fakeSocket()
    const events = chat.chatSocket({ env: {} })
    events.onOpen(new Event('open'), ws)
    const send = async (frame: unknown) => {
      events.onMessage({ data: JSON.stringify(frame) }, ws)
      await settle()
    }
    const close = async () => {
      events.onClose(new Event('close'), ws)
      await settle()
    }
    return { ws, send, close }
  }

  it('delivers a publish to every member of the room and not to others', async () => {
    const { chat } = await loadGenerated(['chat'])
    const [one, two, outsider] = [connect(chat), connect(chat), connect(chat)]
    await one.send({ type: 'join', room: 'lobby' })
    await two.send({ type: 'join', room: 'lobby' })
    await outsider.send({ type: 'join', room: 'elsewhere' })

    await one.send({ type: 'publish', room: 'lobby', data: 'hi' })

    const message = { type: 'message', room: 'lobby', data: 'hi' }
    expect(one.ws.sent).toContainEqual(message)
    expect(two.ws.sent).toContainEqual(message)
    expect(outsider.ws.sent).not.toContainEqual(message)
  })

  it('acknowledges join and leave and stops delivering after leave', async () => {
    const { chat } = await loadGenerated(['chat'])
    const [one, two] = [connect(chat), connect(chat)]
    await one.send({ type: 'join', room: 'lobby' })
    await two.send({ type: 'join', room: 'lobby' })

    await two.send({ type: 'leave', room: 'lobby' })
    await one.send({ type: 'publish', room: 'lobby', data: 'hi' })

    expect(two.ws.sent).toEqual([
      { type: 'joined', room: 'lobby' },
      { type: 'left', room: 'lobby' },
    ])
    expect(one.ws.sent).toContainEqual({ type: 'message', room: 'lobby', data: 'hi' })
  })

  it('rejects an invalid frame with a typed error and the connection keeps working', async () => {
    const { chat } = await loadGenerated(['chat'])
    const client = connect(chat)

    await client.send({ type: 'teleport' })
    await client.send({ type: 'join', room: '' })
    await client.send({ type: 'join', room: 'lobby' })

    expect(client.ws.sent.map((frame) => frame.type)).toEqual(['error', 'error', 'joined'])
    expect(client.ws.sent[0]?.code).toBe('invalid_message')
    expect(client.ws.closed).toBe(false)
  })

  it('leaves every room on close so later publishes skip the closed socket', async () => {
    const { chat } = await loadGenerated(['chat'])
    const [one, two] = [connect(chat), connect(chat)]
    await one.send({ type: 'join', room: 'lobby' })
    await two.send({ type: 'join', room: 'lobby' })

    await one.close()
    await two.send({ type: 'publish', room: 'lobby', data: 'hi' })

    expect(one.ws.sent).toEqual([{ type: 'joined', room: 'lobby' }])
  })

  it('lets app code publish into a room through getBroadcaster', async () => {
    const { chat, getBroadcaster } = await loadGenerated(['chat'])
    const client = connect(chat)
    await client.send({ type: 'join', room: 'lobby' })

    getBroadcaster({}, 'chat').publish('lobby', {
      type: 'message',
      room: 'lobby',
      data: 'from-job',
    })

    expect(client.ws.sent).toContainEqual({ type: 'message', room: 'lobby', data: 'from-job' })
  })

  it('keeps rooms with the same name on two sockets apart', async () => {
    const { chat, getBroadcaster } = await loadGenerated(['chat'])
    const client = connect(chat)
    await client.send({ type: 'join', room: 'lobby' })

    expect(getBroadcaster({}, 'account').publish('lobby', { data: 'private' })).toBe(0)
    expect(getBroadcaster({}, 'account').count('lobby')).toBe(0)
    expect(getBroadcaster({}, 'chat').count('lobby')).toBe(1)

    expect(client.ws.sent).toEqual([{ type: 'joined', room: 'lobby' }])
  })
})

describe.each(['cloudflare-workers', 'node'] as const)('kivo add websocket (%s)', (runtime) => {
  const create = () => makeProject(...(runtime === 'node' ? ['--runtime', 'node'] : []))
  const withWebsocket = async () => {
    const root = await create()
    await kivo(root, 'add', 'websocket', '--provider', 'hono')
    return root
  }

  it('creates the files, records the capability and hints the install', async () => {
    const root = await create()

    const result = await kivo(root, 'add', 'websocket', '--provider', 'hono')

    expect(result.code, result.stderr).toBe(0)
    for (const path of STATIC_PATHS) {
      expect(result.stdout).toContain(`create ${path}`)
      expect(await read(root, path)).toBeTruthy()
    }
    expect((await readManifest(root)).capabilities.websocket).toEqual({ provider: 'hono' })
    expect(result.stdout.includes('add -D @types/ws')).toBe(runtime === 'node')
    expect(result.stdout).toMatch(/memory/i)
  })

  it('rerun changes nothing', async () => {
    const root = await withWebsocket()

    const rerun = await kivo(root, 'add', 'websocket', '--provider', 'hono')

    expect(rerun.code).toBe(0)
    expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)
  })

  it('g websocket without the capability exits 2 with a hint and writes nothing', async () => {
    const root = await create()

    const result = await kivo(root, 'g', 'websocket', 'chat')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('kivo add websocket --provider hono')
    expect((await readManifest(root)).websockets).toEqual([])
  })

  it('g websocket creates handler, test and registry and records the socket', async () => {
    const root = await withWebsocket()

    const result = await kivo(root, 'g', 'websocket', 'chat')

    expect(result.code, result.stderr).toBe(0)
    for (const path of [SOCKET, SOCKET_TEST]) {
      expect(result.stdout).toContain(`create ${path}`)
      expect(await read(root, path)).toBeTruthy()
    }
    expect(result.stdout).toContain(`update ${WEBSOCKET_REGISTRY_PATH}`)
    expect((await readManifest(root)).websockets).toEqual([{ name: 'chat' }])
  })

  it('g websocket rerun changes nothing and a second socket extends the registry', async () => {
    const root = await withWebsocket()
    await kivo(root, 'g', 'websocket', 'chat')

    const rerun = await kivo(root, 'g', 'websocket', 'chat')
    expect(rerun.code).toBe(0)
    expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)

    const second = await kivo(root, 'g', 'websocket', 'order-feed')
    expect(second.code).toBe(0)
    expect(second.stdout).toContain(`update ${WEBSOCKET_REGISTRY_PATH}`)
    expect((await readManifest(root)).websockets).toHaveLength(2)
  })

  it('g websocket --dry-run writes nothing', async () => {
    const root = await withWebsocket()

    const result = await kivo(root, 'g', 'websocket', 'chat', '--dry-run')

    expect(result.code).toBe(0)
    expect(result.stdout).toContain(`create ${SOCKET}`)
    expect((await readManifest(root)).websockets).toEqual([])
  })

  it('g websocket rejects missing, invalid and extra names with exit 2', async () => {
    const root = await withWebsocket()

    expect((await kivo(root, 'g', 'websocket')).code).toBe(2)
    expect((await kivo(root, 'g', 'websocket', 'Chat_Room')).code).toBe(2)
    expect((await kivo(root, 'g', 'websocket', 'a', 'b')).code).toBe(2)
    expect((await kivo(root, 'g', 'websocket', 'a-very-long-socket-na')).code).toBe(2)
  })

  it('g websocket rejects names that collide on the same identifier', async () => {
    const root = await withWebsocket()
    await kivo(root, 'g', 'websocket', 'a-1')

    expect((await kivo(root, 'g', 'websocket', 'a1')).code).toBe(2)
  })

  it('restores the registry from the manifest when the capability is re-added', async () => {
    const root = await withWebsocket()
    await kivo(root, 'g', 'websocket', 'chat')
    await rm(join(root, WEBSOCKET_REGISTRY_PATH))

    const restored = await kivo(root, 'add', 'websocket', '--provider', 'hono')

    expect(restored.code, restored.stderr).toBe(0)
    expect(restored.stdout).toContain(`create ${WEBSOCKET_REGISTRY_PATH}`)
    expect((await readManifest(root)).websockets).toEqual([{ name: 'chat' }])
    expect(await read(root, WEBSOCKET_REGISTRY_PATH)).not.toBe('')
  })

  it('mounts the registry the same way whatever the install order', async () => {
    const first = await create()
    await kivo(first, 'add', 'websocket', '--provider', 'hono')
    await kivo(first, 'add', 'logger', '--provider', 'console')
    const second = await create()
    await kivo(second, 'add', 'logger', '--provider', 'console')
    await kivo(second, 'add', 'websocket', '--provider', 'hono')

    expect(await read(first, 'src/middleware.generated.ts')).toBe(
      await read(second, 'src/middleware.generated.ts'),
    )
    expect(await read(first, WEBSOCKET_REGISTRY_PATH)).toBe(
      await read(second, WEBSOCKET_REGISTRY_PATH),
    )
  })
})

describe('websocket and set runtime hints', () => {
  const hintsOf = (result: { json?: unknown }) =>
    ((result.json as { hints?: string[] }).hints ?? []).join('\n')

  it('hints ws and its types when switching to node and removes them going back', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'websocket', '--provider', 'hono')

    const toNode = await kivo(root, 'set', 'runtime', 'node', '--json')

    expect(toNode.code, toNode.stderr).toBe(0)
    expect(hintsOf(toNode)).toMatch(/install: \w+ add ws@\d/)
    expect(hintsOf(toNode)).toMatch(/install: \w+ add -D @types\/ws@\d/)
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({
        dependencies: { ws: '8.22.0' },
        devDependencies: { '@types/ws': '8.18.2' },
      }),
    )
    const toWorkers = await kivo(root, 'set', 'runtime', 'cloudflare-workers', '--json')
    expect(toWorkers.code, toWorkers.stderr).toBe(0)
    expect(hintsOf(toWorkers)).toMatch(/remove: \w+ remove .*\bws\b/)
    expect(hintsOf(toWorkers)).not.toMatch(/install: \w+ add ws@/)
  })

  it('does not hint provider packages already installed', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'websocket', '--provider', 'hono')
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({
        dependencies: { ws: '8.22.0' },
        devDependencies: { '@types/ws': '8.18.2' },
      }),
    )

    const result = await kivo(root, 'set', 'runtime', 'node', '--json')

    expect(hintsOf(result)).not.toMatch(/add (-D )?(ws|@types\/ws)@/)
  })
})

describe('websocket on the node entry', () => {
  it('wires an unedited src/index.ts, is idempotent and survives a runtime round trip', async () => {
    const root = await makeProject('--runtime', 'node')
    const starter = await read(root, 'src/index.ts')

    const added = await kivo(root, 'add', 'websocket', '--provider', 'hono')

    expect(added.code, added.stderr).toBe(0)
    expect(added.stdout).toContain('update src/index.ts')
    const wired = await read(root, 'src/index.ts')
    expect(wired).not.toBe(starter)
    const rerun = await kivo(root, 'add', 'websocket', '--provider', 'hono')
    expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)
    expect(rerun.stderr).not.toContain('warning')
    expect((await kivo(root, 'set', 'runtime', 'cloudflare-workers')).code).toBe(0)
    expect((await kivo(root, 'set', 'runtime', 'node')).code).toBe(0)
    expect(await read(root, 'src/index.ts')).toBe(wired)
  })

  it.each([
    ['scheduler', 'websocket'],
    ['websocket', 'scheduler'],
    ['telemetry', 'websocket'],
  ])('wires src/index.ts without warnings in any order: %s then %s', async (first, second) => {
    const root = await makeProject('--runtime', 'node')
    const starter = await read(root, 'src/index.ts')
    await kivo(root, 'add', 'config', '--provider', 'zod')
    const providers: Record<string, string> = {
      scheduler: 'native',
      websocket: 'hono',
      telemetry: 'otel',
    }

    const one = await kivo(root, 'add', first as string, '--provider', providers[first] as string)
    const two = await kivo(root, 'add', second as string, '--provider', providers[second] as string)

    expect(one.stderr).not.toContain('warning')
    expect(two.stderr).not.toContain('warning')
    expect(await read(root, 'src/index.ts')).not.toBe(starter)
  })

  it('leaves an edited src/index.ts alone and warns with the wiring hint', async () => {
    const root = await makeProject('--runtime', 'node')
    const edited = `${await read(root, 'src/index.ts')}\nexport const marker = 1\n`
    await writeFile(join(root, 'src/index.ts'), edited)

    const result = await kivo(root, 'add', 'websocket', '--provider', 'hono')

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).not.toContain('update src/index.ts')
    expect(result.stderr).toContain('websocketServer')
    expect(await read(root, 'src/index.ts')).toBe(edited)
  })

  it('does not touch src/index.ts on workers', async () => {
    const root = await makeProject()
    const starter = await read(root, 'src/index.ts')

    const result = await kivo(root, 'add', 'websocket', '--provider', 'hono')

    expect(result.stdout).not.toContain('src/index.ts')
    expect(await read(root, 'src/index.ts')).toBe(starter)
  })
})

describe('websocket manifest and help', () => {
  it('defaults the websockets collection for older manifests', async () => {
    const root = await makeProject()
    const manifest = await readManifest(root)
    delete manifest.websockets
    await writeFile(join(root, '.kivo/manifest.json'), JSON.stringify(manifest, null, 2))

    const result = await kivo(root, 'add', 'websocket', '--provider', 'hono')

    expect(result.code, result.stderr).toBe(0)
    expect((await readManifest(root)).websockets).toEqual([])
  })

  it('lists the capability and the generator in the help', async () => {
    const root = await makeProject()

    const result = await kivo(root, '--help')

    expect(result.stdout).toContain('generate websocket <name>')
    expect(result.stdout).toContain('websocket [hono')
  })
})

import { execFile } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { capabilities } from '../packages/cli/src/capabilities.js'
import { listenerFiles } from '../packages/cli/src/events-templates.js'
import type { Manifest } from '../packages/cli/src/manifest.js'
import { renderManifestFiles } from '../packages/cli/src/render.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const run = promisify(execFile)
const makeTempDir = useTempDirs()
const biome = join(import.meta.dirname, '../node_modules/.bin/biome')

const PORT = 'src/shared/ports/event-bus.port.ts'
const ADAPTER = 'src/shared/adapters/memory-event-bus.adapter.ts'
const ADAPTER_TEST = 'src/shared/adapters/memory-event-bus.adapter.test.ts'
const CLIENT = 'src/shared/events/client.ts'
const REGISTRY = 'src/events.generated.ts'
const STATIC_PATHS = [PORT, ADAPTER, ADAPTER_TEST, CLIENT, REGISTRY]

const manifestFor = (
  runtime: Manifest['runtime'],
  events: string[] = [],
  installed = true,
): Manifest => ({
  version: 1,
  runtime,
  validation: 'zod',
  modules: {},
  capabilities: installed ? { events: { provider: 'memory' } } : {},
  jobs: [],
  schedules: [],
  listeners: events.map((event) => ({ name: event, event })),
  httpClients: [],
  websockets: [],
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

const readManifest = async (root: string) =>
  JSON.parse(await readFile(join(root, '.kivo/manifest.json'), 'utf8'))

describe('events capability', () => {
  it('is registered with a memory provider for both runtimes', () => {
    expect(capabilities.events?.providers.memory?.runtimes).toEqual(['cloudflare-workers', 'node'])
  })

  it('renders port, adapter, test, client and an empty registry', () => {
    const files = renderManifestFiles(manifestFor('node'))

    expect(Object.keys(files)).toEqual(expect.arrayContaining(STATIC_PATHS))
  })

  it('renders nothing when not installed', () => {
    const files = renderManifestFiles(manifestFor('node', [], false))

    expect(Object.keys(files)).not.toContain(PORT)
    expect(Object.keys(files)).not.toContain(REGISTRY)
  })

  it('does not own listener files in the capability render', () => {
    const files = renderManifestFiles(manifestFor('node', ['user-created']))

    expect(Object.keys(files)).not.toContain('src/listeners/user-created.listener.ts')
    expect(Object.keys(files)).not.toContain('src/events/user-created.event.ts')
    expect(files[REGISTRY]).toContain('user-created')
  })

  it.each([
    ['cloudflare-workers', []],
    ['node', []],
    ['cloudflare-workers', ['user-created', 'user', 'order-paid-in-full']],
    ['node', ['user-created', 'user', 'order-paid-in-full']],
    ['node', ['order', 'user']],
    ['node', ['a', 'a-1', 'a-b', 'a-b-c', 'a-bc', 'a1', 'a10', 'a2', 'ab', 'a_b']],
    ['node', ['a2', 'a10', 'a-b', 'a_b']],
  ] as const)(
    'rendered files are byte-identical to biome format: %s %j',
    async (runtime, events) => {
      const dir = await makeTempDir()
      await writeFile(join(dir, 'biome.json'), biomeConfig)
      const files = renderManifestFiles(manifestFor(runtime, [...events]))
      const all: Record<string, string> = Object.assign(
        {},
        files,
        ...events.map((event) => listenerFiles(event)),
      )
      const paths = [
        ...STATIC_PATHS,
        ...events.flatMap((event) => Object.keys(listenerFiles(event))),
      ]
      const written: string[] = []
      for (const [index, path] of paths.entries()) {
        const file = join(dir, `${index}.ts`)
        await writeFile(file, all[path] as string)
        written.push(file)
      }

      await expect(run(biome, ['check', '--config-path', dir, ...written])).resolves.toBeDefined()
    },
  )
})

type Bus = {
  publish(event: string, payload: unknown): Promise<void>
  subscribe(event: string, listener: (payload: never) => void | Promise<void>): () => void
}

async function loadBus(
  events: Record<string, z.ZodType>,
  options: { logger?: { error: (message: string, fields?: Record<string, unknown>) => void } } = {},
) {
  const dir = await makeTempDir()
  const files = renderManifestFiles(manifestFor('node'))
  await mkdir(join(dir, 'ports'))
  await writeFile(join(dir, 'ports/event-bus.port.ts'), files[PORT] as string)
  await writeFile(join(dir, 'adapter.ts'), files[ADAPTER] as string)
  const module = (await import(join(dir, 'adapter.ts'))) as {
    createMemoryEventBus: (events: unknown, options?: unknown) => Bus
  }
  return module.createMemoryEventBus(events, options)
}

describe('memory event bus adapter', () => {
  const events = { 'user-created': z.object({ id: z.string() }) }

  it('delivers a valid payload to every subscriber', async () => {
    const bus = await loadBus(events)
    const first = vi.fn()
    const second = vi.fn()
    bus.subscribe('user-created', first)
    bus.subscribe('user-created', second)

    await bus.publish('user-created', { id: 'u1' })

    expect(first).toHaveBeenCalledExactlyOnceWith({ id: 'u1' })
    expect(second).toHaveBeenCalledExactlyOnceWith({ id: 'u1' })
  })

  it('rejects an invalid payload and calls nobody', async () => {
    const bus = await loadBus(events)
    const listener = vi.fn()
    bus.subscribe('user-created', listener)

    await expect(bus.publish('user-created', { id: 1 })).rejects.toThrow()
    expect(listener).not.toHaveBeenCalled()
  })

  it('rejects an unknown event', async () => {
    const bus = await loadBus(events)

    await expect(bus.publish('nope', {})).rejects.toThrow(/unknown event/)
  })

  it('passes the parsed payload to listeners', async () => {
    const bus = await loadBus({ tick: z.object({ at: z.coerce.number() }) })
    const listener = vi.fn()
    bus.subscribe('tick', listener)

    await bus.publish('tick', { at: '5' })

    expect(listener).toHaveBeenCalledWith({ at: 5 })
  })

  it('isolates failing listeners, sync or async, and logs them', async () => {
    const logger = { error: vi.fn() }
    const bus = await loadBus(events, { logger })
    const healthy = vi.fn()
    const boom = new Error('boom')
    bus.subscribe('user-created', () => {
      throw boom
    })
    bus.subscribe('user-created', async () => {
      throw new Error('late')
    })
    bus.subscribe('user-created', healthy)

    await expect(bus.publish('user-created', { id: 'u1' })).resolves.toBeUndefined()

    expect(healthy).toHaveBeenCalledOnce()
    expect(logger.error).toHaveBeenCalledTimes(2)
    expect(logger.error).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ event: 'user-created', error: boom }),
    )
  })

  it('unsubscribes', async () => {
    const bus = await loadBus(events)
    const listener = vi.fn()
    const off = bus.subscribe('user-created', listener)
    off()

    await bus.publish('user-created', { id: 'u1' })

    expect(listener).not.toHaveBeenCalled()
  })

  it('publishing with no subscribers still validates', async () => {
    const bus = await loadBus(events)

    await expect(bus.publish('user-created', { id: 'u1' })).resolves.toBeUndefined()
    await expect(bus.publish('user-created', {})).rejects.toThrow()
  })
})

describe.each(['cloudflare-workers', 'node'] as const)('kivo add events (%s)', (runtime) => {
  const create = () => makeProject(...(runtime === 'node' ? ['--runtime', 'node'] : []))
  const withEvents = async () => {
    const root = await create()
    await kivo(root, 'add', 'events', '--provider', 'memory')
    return root
  }

  it('creates the files and records the capability', async () => {
    const root = await create()

    const result = await kivo(root, 'add', 'events', '--provider', 'memory')

    expect(result.code).toBe(0)
    for (const path of STATIC_PATHS) {
      expect(result.stdout).toContain(`create ${path}`)
      expect(await readFile(join(root, path), 'utf8')).toBeTruthy()
    }
    expect((await readManifest(root)).capabilities.events).toEqual({ provider: 'memory' })
  })

  it('rerun changes nothing', async () => {
    const root = await withEvents()

    const rerun = await kivo(root, 'add', 'events', '--provider', 'memory')

    expect(rerun.code).toBe(0)
    expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)
  })

  it('g listener without events exits 2 with a hint and writes nothing', async () => {
    const root = await create()

    const result = await kivo(root, 'g', 'listener', 'user-created')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('kivo add events --provider memory')
    expect((await readManifest(root)).listeners).toEqual([])
  })

  it('g listener creates event, listener, test, registry and records the listener', async () => {
    const root = await withEvents()

    const result = await kivo(root, 'g', 'listener', 'user-created')

    expect(result.code).toBe(0)
    for (const path of [
      'src/events/user-created.event.ts',
      'src/listeners/user-created.listener.ts',
      'src/listeners/user-created.listener.test.ts',
    ]) {
      expect(result.stdout).toContain(`create ${path}`)
    }
    expect(result.stdout).toContain(`update ${REGISTRY}`)
    expect(await readFile(join(root, REGISTRY), 'utf8')).toContain('user-created')
    expect((await readManifest(root)).listeners).toEqual([
      { name: 'user-created', event: 'user-created' },
    ])
  })

  it('g listener rerun changes nothing and a second event extends the registry', async () => {
    const root = await withEvents()
    await kivo(root, 'g', 'listener', 'user-created')

    const rerun = await kivo(root, 'g', 'listener', 'user-created')
    expect(rerun.code).toBe(0)
    expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)

    const second = await kivo(root, 'g', 'listener', 'order-paid')
    expect(second.code).toBe(0)
    expect(second.stdout).toContain(`update ${REGISTRY}`)
    expect((await readManifest(root)).listeners).toHaveLength(2)
  })

  it('g listener --dry-run writes nothing', async () => {
    const root = await withEvents()

    const result = await kivo(root, 'g', 'listener', 'user-created', '--dry-run')

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('create src/listeners/user-created.listener.ts')
    expect((await readManifest(root)).listeners).toEqual([])
  })

  it('g listener rejects missing, invalid and extra names with exit 2', async () => {
    const root = await withEvents()

    expect((await kivo(root, 'g', 'listener')).code).toBe(2)
    expect((await kivo(root, 'g', 'listener', 'User_Created')).code).toBe(2)
    expect((await kivo(root, 'g', 'listener', 'a', 'b')).code).toBe(2)
  })

  it('g listener rejects events that collide on the same identifier', async () => {
    const root = await withEvents()
    await kivo(root, 'g', 'listener', 'a-1')

    const result = await kivo(root, 'g', 'listener', 'a1')

    expect(result.code).toBe(2)
  })

  it('g listener --json carries the changes', async () => {
    const root = await withEvents()

    const result = await kivo(root, 'g', 'listener', 'user-created', '--json')

    expect(result.code).toBe(0)
    expect(result.json).toMatchObject({ ok: true, code: 0 })
  })

  it('an edited listener is kept when another listener is generated', async () => {
    const root = await withEvents()
    await kivo(root, 'g', 'listener', 'user-created')
    const path = join(root, 'src/listeners/user-created.listener.ts')
    const edited = `${await readFile(path, 'utf8')}\nexport const marker = 1\n`
    await writeFile(path, edited)

    const result = await kivo(root, 'g', 'listener', 'order-paid')

    expect(result.code).toBe(0)
    expect(await readFile(path, 'utf8')).toBe(edited)
  })

  it('rerunning add events and set runtime keep an edited listener without conflict', async () => {
    const root = await withEvents()
    await kivo(root, 'g', 'listener', 'user-created')
    const path = join(root, 'src/listeners/user-created.listener.ts')
    const edited = `${await readFile(path, 'utf8')}\nexport const marker = 1\n`
    await writeFile(path, edited)

    const rerun = await kivo(root, 'add', 'events', '--provider', 'memory')
    const swapped = await kivo(
      root,
      'set',
      'runtime',
      runtime === 'node' ? 'cloudflare-workers' : 'node',
    )

    expect(rerun.code).toBe(0)
    expect(rerun.stdout).not.toContain('conflict')
    expect(swapped.code).toBe(0)
    expect(await readFile(path, 'utf8')).toBe(edited)
  })

  it('set runtime keeps listeners rendered', async () => {
    const root = await withEvents()
    await kivo(root, 'g', 'listener', 'user-created')
    const target = runtime === 'node' ? 'cloudflare-workers' : 'node'

    const result = await kivo(root, 'set', 'runtime', target)

    expect(result.code).toBe(0)
    expect(
      await readFile(join(root, 'src/listeners/user-created.listener.ts'), 'utf8'),
    ).toBeTruthy()
  })
})

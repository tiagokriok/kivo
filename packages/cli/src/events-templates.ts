import type { Manifest } from './manifest.js'
import { toPascalCase } from './render.js'

export const EVENT_BUS_PORT_PATH = 'src/shared/ports/event-bus.port.ts'
export const MEMORY_EVENT_BUS_ADAPTER_PATH = 'src/shared/adapters/memory-event-bus.adapter.ts'
export const MEMORY_EVENT_BUS_TEST_PATH = 'src/shared/adapters/memory-event-bus.adapter.test.ts'
export const EVENT_BUS_CLIENT_PATH = 'src/shared/events/client.ts'
export const EVENTS_REGISTRY_PATH = 'src/events.generated.ts'

export const eventFilePath = (event: string) => `src/events/${event}.event.ts`
export const listenerFilePath = (event: string) => `src/listeners/${event}.listener.ts`
export const listenerTestFilePath = (event: string) => `src/listeners/${event}.listener.test.ts`

const eventKey = (event: string) => (/^[A-Za-z_$][\w$]*$/.test(event) ? event : `'${event}'`)

const camelCase = (event: string) => {
  const pascal = toPascalCase(event)
  return pascal.charAt(0).toLowerCase() + pascal.slice(1)
}

export const eventNames = (event: string) => {
  const pascal = toPascalCase(event)
  return {
    schema: `${camelCase(event)}Event`,
    payload: `${pascal}Payload`,
    handler: `handle${pascal}`,
  }
}

export const eventBusPort = () => `import type { z } from 'zod'

export type EventMap = Record<string, z.ZodType>

export type EventListener<T> = (payload: T) => void | Promise<void>

export type EventBus<E extends EventMap> = {
  publish<K extends keyof E & string>(event: K, payload: z.input<E[K]>): Promise<void>
  subscribe<K extends keyof E & string>(
    event: K,
    listener: EventListener<z.output<E[K]>>,
  ): () => void
}
`

export const memoryEventBusAdapter =
  () => `import type { EventBus, EventListener, EventMap } from '../ports/event-bus.port'

export type EventErrorLogger = {
  error(message: string, fields?: Record<string, unknown>): void
}

const consoleErrorLogger: EventErrorLogger = {
  error: (message, fields) => console.error(message, fields),
}

export function createMemoryEventBus<E extends EventMap>(
  events: E,
  options: { logger?: EventErrorLogger } = {},
): EventBus<E> {
  const { logger = consoleErrorLogger } = options
  const listeners = new Map<string, Set<EventListener<never>>>()

  return {
    async publish(event, payload) {
      if (!Object.hasOwn(events, event)) throw new Error(\`unknown event "\${event}"\`)
      const parsed = events[event].parse(payload)
      const handlers = [...(listeners.get(event) ?? [])]
      await Promise.all(
        handlers.map(async (handler) => {
          try {
            await handler(parsed as never)
          } catch (error) {
            logger.error('event listener failed', { event, error })
          }
        }),
      )
    },
    subscribe(event, listener) {
      const subscribed = listeners.get(event) ?? new Set()
      subscribed.add(listener)
      listeners.set(event, subscribed)
      return () => {
        subscribed.delete(listener)
      }
    },
  }
}
`

export const memoryEventBusTestFile = () => `import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { createMemoryEventBus } from './memory-event-bus.adapter'

const events = { 'user-created': z.object({ id: z.string() }) }

describe('memory event bus', () => {
  it('delivers a valid payload to every subscriber', async () => {
    const bus = createMemoryEventBus(events)
    const first = vi.fn()
    const second = vi.fn()
    bus.subscribe('user-created', first)
    bus.subscribe('user-created', second)

    await bus.publish('user-created', { id: 'u1' })

    expect(first).toHaveBeenCalledExactlyOnceWith({ id: 'u1' })
    expect(second).toHaveBeenCalledExactlyOnceWith({ id: 'u1' })
  })

  it('rejects an invalid payload without calling listeners', async () => {
    const bus = createMemoryEventBus(events)
    const listener = vi.fn()
    bus.subscribe('user-created', listener)

    await expect(bus.publish('user-created', { id: 1 } as never)).rejects.toThrow()
    expect(listener).not.toHaveBeenCalled()
  })

  it('isolates failing listeners and logs them', async () => {
    const logger = { error: vi.fn() }
    const bus = createMemoryEventBus(events, { logger })
    const healthy = vi.fn()
    bus.subscribe('user-created', () => {
      throw new Error('sync failure')
    })
    bus.subscribe('user-created', async () => {
      throw new Error('async failure')
    })
    bus.subscribe('user-created', healthy)

    await expect(bus.publish('user-created', { id: 'u1' })).resolves.toBeUndefined()

    expect(healthy).toHaveBeenCalledOnce()
    expect(logger.error).toHaveBeenCalledTimes(2)
  })

  it('stops delivering after unsubscribe', async () => {
    const bus = createMemoryEventBus(events)
    const listener = vi.fn()
    const unsubscribe = bus.subscribe('user-created', listener)
    unsubscribe()

    await bus.publish('user-created', { id: 'u1' })

    expect(listener).not.toHaveBeenCalled()
  })
})
`

export const eventBusClientFile =
  () => `import { events, registerListeners } from '../../events.generated'
import { createMemoryEventBus } from '../adapters/memory-event-bus.adapter'
import type { EventBus } from '../ports/event-bus.port'

const bus = createMemoryEventBus(events)
registerListeners(bus)

export function getEventBus(_env: object = {}): EventBus<typeof events> {
  return bus
}
`

const wrapSignature = (head: string, param: string, tail: string) => {
  const line = `${head}(${param})${tail}`
  return line.length <= 100 ? line : `${head}(\n  ${param},\n)${tail}`
}

export const eventFile = (event: string) => {
  const { schema, payload } = eventNames(event)
  return `import { z } from 'zod'

export const ${schema} = z.object({
  id: z.string(),
})

export type ${payload} = z.infer<typeof ${schema}>
`
}

export const listenerFile = (event: string) => {
  const { payload, handler } = eventNames(event)
  return `import type { ${payload} } from '../events/${event}.event'

${wrapSignature(`export async function ${handler}`, `_payload: ${payload}`, ': Promise<void> {}')}
`
}

export const listenerTestFile = (event: string) => {
  const { schema, handler } = eventNames(event)
  return `import { describe, expect, it, vi } from 'vitest'
import { ${schema} } from '../events/${event}.event'
import { createMemoryEventBus } from '../shared/adapters/memory-event-bus.adapter'
import { getEventBus } from '../shared/events/client'
import { ${handler} } from './${event}.listener'

describe('${event} listener', () => {
  it('is registered on the shared bus', async () => {
    const bus = getEventBus()

    await expect(bus.publish('${event}', { id: 'evt_1' })).resolves.toBeUndefined()
  })

  it('rejects an invalid payload', async () => {
    await expect(getEventBus().publish('${event}', {} as never)).rejects.toThrow()
  })

  it('does not break other listeners when it fails', async () => {
    const logger = { error: vi.fn() }
    const bus = createMemoryEventBus({ ${eventKey(event)}: ${schema} }, { logger })
    const healthy = vi.fn()
    bus.subscribe('${event}', () => {
      throw new Error('failure')
    })
    bus.subscribe('${event}', ${handler})
    bus.subscribe('${event}', healthy)

    await bus.publish('${event}', { id: 'evt_1' })

    expect(healthy).toHaveBeenCalledOnce()
    expect(logger.error).toHaveBeenCalledOnce()
  })
})
`
}

const importSortKey = (line: string) => /from '([^']+)'/.exec(line)?.[1] ?? line

const charRank = (char: string) => (char === '.' ? 0 : char === '-' ? 1 : 2)

const naturalCompare = (left: string, right: string) => {
  const tokens = (value: string) => value.match(/\d+|./g) ?? []
  const [a, b] = [tokens(left), tokens(right)]
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    const [x, y] = [a[index] as string, b[index] as string]
    if (x === y) continue
    const numeric = /^\d/.test(x) && /^\d/.test(y)
    if (numeric) return Number(x) - Number(y)
    const [rankX, rankY] = [charRank(x), charRank(y)]
    if (rankX !== rankY) return rankX - rankY
    const [lowerX, lowerY] = [x.toLowerCase(), y.toLowerCase()]
    if (lowerX !== lowerY) return lowerX < lowerY ? -1 : 1
  }
  return a.length - b.length
}

export const eventsRegistryFile = (listeners: Manifest['listeners']) => {
  const events = [...new Set(listeners.map((listener) => listener.event))].sort()
  const imports = [
    "import type { EventBus } from './shared/ports/event-bus.port'",
    ...events.flatMap((event) => {
      const { schema, handler } = eventNames(event)
      return [
        `import { ${schema} } from './events/${event}.event'`,
        `import { ${handler} } from './listeners/${event}.listener'`,
      ]
    }),
  ].sort((a, b) => naturalCompare(importSortKey(a), importSortKey(b)))
  const entries = events.map((event) => `  ${eventKey(event)}: ${eventNames(event).schema},\n`)
  const object = events.length === 0 ? '{}' : `{\n${entries.join('')}}`
  const bus = events.length === 0 ? '_bus' : 'bus'
  const subscriptions = events
    .map((event) => `  bus.subscribe('${event}', ${eventNames(event).handler})\n`)
    .join('')
  return `${imports.join('\n')}

export const events = ${object}

export function registerListeners(${bus}: EventBus<typeof events>): void {${
    events.length === 0 ? '}' : `\n${subscriptions}}`
  }
`
}

export const eventsFiles = (manifest: Manifest): Record<string, string> => ({
  [EVENT_BUS_PORT_PATH]: eventBusPort(),
  [MEMORY_EVENT_BUS_ADAPTER_PATH]: memoryEventBusAdapter(),
  [MEMORY_EVENT_BUS_TEST_PATH]: memoryEventBusTestFile(),
  [EVENT_BUS_CLIENT_PATH]: eventBusClientFile(),
  [EVENTS_REGISTRY_PATH]: eventsRegistryFile(manifest.listeners),
  ...Object.fromEntries(
    [...new Set(manifest.listeners.map((listener) => listener.event))].flatMap((event) => [
      [eventFilePath(event), eventFile(event)],
      [listenerFilePath(event), listenerFile(event)],
      [listenerTestFilePath(event), listenerTestFile(event)],
    ]),
  ),
})

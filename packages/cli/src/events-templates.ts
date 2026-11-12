import type { Manifest } from './manifest.js'
import { toPascalCase } from './render.js'
import { isTraced } from './telemetry-async-templates.js'

export const EVENT_BUS_PORT_PATH = 'src/shared/ports/event-bus.port.ts'
export const MEMORY_EVENT_BUS_ADAPTER_PATH = 'src/shared/adapters/memory-event-bus.adapter.ts'
export const MEMORY_EVENT_BUS_TEST_PATH = 'src/shared/adapters/memory-event-bus.adapter.test.ts'
export const MEMORY_EVENT_BUS_TRACING_TEST_PATH =
  'src/shared/adapters/memory-event-bus.tracing.test.ts'
export const EVENT_BUS_CLIENT_PATH = 'src/shared/events/client.ts'
export const EVENTS_REGISTRY_PATH = 'src/events.generated.ts'

export const eventFilePath = (event: string) => `src/events/${event}.event.ts`
export const listenerFilePath = (event: string) => `src/listeners/${event}.listener.ts`
export const listenerTestFilePath = (event: string) => `src/listeners/${event}.listener.test.ts`

export const eventKey = (event: string) => (/^[A-Za-z_$][\w$]*$/.test(event) ? event : `'${event}'`)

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

export const memoryEventBusAdapter = (
  traced = false,
) => `import type { EventBus, EventListener, EventMap } from '../ports/event-bus.port'${traced ? "\nimport type { Telemetry } from '../ports/telemetry.port'\nimport { traceListener } from '../telemetry/tracing'" : ''}

export type EventErrorLogger = {
  error(message: string, fields?: Record<string, unknown>): void
}

const consoleErrorLogger: EventErrorLogger = {
  error: (message, fields) => console.error(message, fields),
}

export function createMemoryEventBus<E extends EventMap>(
  events: E,
  options: {
    logger?: EventErrorLogger${traced ? '\n    telemetry?: Telemetry | (() => Telemetry | undefined)' : ''}
  } = {},
): EventBus<E> {
  const { logger = consoleErrorLogger } = options
  const listeners = new Map<string, Set<EventListener<never>>>()${traced ? "\n  const resolveTelemetry = () =>\n    typeof options.telemetry === 'function' ? options.telemetry() : options.telemetry" : ''}

  return {
    async publish(event, payload) {
      if (!Object.hasOwn(events, event)) throw new Error(\`unknown event "\${event}"\`)
      const parsed = events[event].parse(payload)
      const handlers = [...(listeners.get(event) ?? [])]
      await Promise.all(
        handlers.map(async (handler) => {
          try {
            ${traced ? 'await traceListener(resolveTelemetry(), event, () => handler(parsed as never))' : 'await handler(parsed as never)'}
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

export const eventBusClientFile = (manifest?: Manifest) => {
  if (!manifest || !isTraced(manifest)) {
    return `import { events, registerListeners } from '../../events.generated'
import { createMemoryEventBus } from '../adapters/memory-event-bus.adapter'
import type { EventBus } from '../ports/event-bus.port'

const bus = createMemoryEventBus(events)
registerListeners(bus)

export function getEventBus(_env: object = {}): EventBus<typeof events> {
  return bus
}
`
  }
  const node = manifest.runtime === 'node'
  return node
    ? `import { events, registerListeners } from '../../events.generated'
import { createMemoryEventBus } from '../adapters/memory-event-bus.adapter'
import type { EventBus } from '../ports/event-bus.port'
import { getTelemetry } from '../telemetry/client'

let bus: EventBus<typeof events> | undefined

export function getEventBus(_env: object = {}): EventBus<typeof events> {
  if (!bus) {
    bus = createMemoryEventBus(events, { telemetry: () => getTelemetry() })
    registerListeners(bus)
  }
  return bus
}
`
    : `import { events, registerListeners } from '../../events.generated'
import { createMemoryEventBus } from '../adapters/memory-event-bus.adapter'
import type { EventBus } from '../ports/event-bus.port'
import { getTelemetry } from '../telemetry/client'

let bus: EventBus<typeof events> | undefined
let latestEnv: object = {}

export function getEventBus(env?: object): EventBus<typeof events> {
  if (env) latestEnv = env
  if (!bus) {
    bus = createMemoryEventBus(events, { telemetry: () => getTelemetry(latestEnv) })
    registerListeners(bus)
  }
  return bus
}
`
}

export const memoryEventBusTracingTestFile =
  () => `import { ROOT_CONTEXT, trace } from '@opentelemetry/api'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createRecordingTelemetry, parentSpanId } from '../telemetry/memory-exporter'
import { runInContext } from '../telemetry/tracing'
import { createMemoryEventBus } from './memory-event-bus.adapter'

const events = { 'user-created': z.object({ id: z.string() }) }

describe('memory event bus tracing', () => {
  it('records a listener span under the publishing trace', async () => {
    const { telemetry, named } = createRecordingTelemetry()
    const bus = createMemoryEventBus(events, { telemetry })
    bus.subscribe('user-created', () => {})
    const request = telemetry.tracer.startSpan('request')

    await runInContext(trace.setSpan(ROOT_CONTEXT, request), () =>
      bus.publish('user-created', { id: 'u1' }),
    )
    request.end()
    await telemetry.flush()

    expect(parentSpanId(named('listen user-created'))).toBe(named('request')?.spanContext().spanId)
  })

  it('marks a failing listener as an error and keeps isolating it', async () => {
    const { telemetry, spans } = createRecordingTelemetry()
    const bus = createMemoryEventBus(events, { telemetry, logger: { error: () => {} } })
    bus.subscribe('user-created', () => {
      throw new Error('secret-token')
    })
    bus.subscribe('user-created', () => {})

    await expect(bus.publish('user-created', { id: 'u1' })).resolves.toBeUndefined()
    await telemetry.flush()

    const listeners = spans.filter((span) => span.name === 'listen user-created')
    expect(listeners).toHaveLength(2)
    expect(listeners.filter((span) => span.status.code === 2)).toHaveLength(1)
    expect(JSON.stringify(listeners.map((span) => span.attributes))).not.toContain('secret-token')
  })

  it('resolves telemetry lazily so a later telemetry still traces', async () => {
    const { telemetry, named } = createRecordingTelemetry()
    let current: typeof telemetry | undefined
    const bus = createMemoryEventBus(events, { telemetry: () => current })
    bus.subscribe('user-created', () => {})

    await bus.publish('user-created', { id: 'u1' })
    current = telemetry
    await bus.publish('user-created', { id: 'u2' })
    await telemetry.flush()

    expect(named('listen user-created')).toBeDefined()
  })

  it('records no span for an invalid payload', async () => {
    const { telemetry, spans } = createRecordingTelemetry()
    const bus = createMemoryEventBus(events, { telemetry })
    bus.subscribe('user-created', () => {})

    await expect(bus.publish('user-created', { id: 1 } as never)).rejects.toThrow()
    await telemetry.flush()

    expect(spans).toHaveLength(0)
  })
})
`

export const wrapSignature = (head: string, param: string, tail: string) => {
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

vi.mock('./${event}.listener', () => ({ ${handler}: vi.fn() }))

describe('${event} listener', () => {
  it('is registered on the shared bus and receives the payload', async () => {
    const bus = getEventBus()

    await bus.publish('${event}', { id: 'evt_1' })

    expect(${handler}).toHaveBeenCalledExactlyOnceWith({ id: 'evt_1' })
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

export const byBiomeOrder = (left: string, right: string) =>
  `${left}_`.localeCompare(`${right}_`, 'en', { numeric: true })

export const eventsRegistryFile = (listeners: Manifest['listeners']) => {
  const events = [...new Set(listeners.map((listener) => listener.event))].sort(byBiomeOrder)
  const imports = [
    ...events.map(
      (event) => `import { ${eventNames(event).schema} } from './events/${event}.event'`,
    ),
    ...events.map(
      (event) => `import { ${eventNames(event).handler} } from './listeners/${event}.listener'`,
    ),
    "import type { EventBus } from './shared/ports/event-bus.port'",
  ]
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
  [MEMORY_EVENT_BUS_ADAPTER_PATH]: memoryEventBusAdapter(isTraced(manifest)),
  [MEMORY_EVENT_BUS_TEST_PATH]: memoryEventBusTestFile(),
  [EVENT_BUS_CLIENT_PATH]: eventBusClientFile(manifest),
  [EVENTS_REGISTRY_PATH]: eventsRegistryFile(manifest.listeners),
  ...(isTraced(manifest)
    ? { [MEMORY_EVENT_BUS_TRACING_TEST_PATH]: memoryEventBusTracingTestFile() }
    : {}),
})

export const listenerFiles = (event: string): Record<string, string> => ({
  [eventFilePath(event)]: eventFile(event),
  [listenerFilePath(event)]: listenerFile(event),
  [listenerTestFilePath(event)]: listenerTestFile(event),
})

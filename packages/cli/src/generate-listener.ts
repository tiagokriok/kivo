import {
  EVENTS_REGISTRY_PATH,
  eventFilePath,
  listenerFilePath,
  listenerFiles,
  listenerTestFilePath,
} from './events-templates.js'
import { applyGenerated, type GenerateOptions } from './generate.js'
import { type CliIo, UsageError } from './io.js'
import type { Manifest } from './manifest.js'
import type { PlannedChange } from './plan.js'
import { toPascalCase } from './render.js'

export async function generateListener(
  root: string,
  manifest: Manifest,
  event: string,
  options: GenerateOptions,
  io: CliIo,
): Promise<PlannedChange[]> {
  if (!manifest.capabilities.events) {
    throw new UsageError('listener requires events. Run: kivo add events --provider memory')
  }
  const pascal = toPascalCase(event)
  const clash = manifest.listeners.find(
    (listener) => listener.event !== event && toPascalCase(listener.event) === pascal,
  )
  if (clash) {
    throw new UsageError(`event "${event}" collides with "${clash.event}" (same identifier)`)
  }
  const recorded = manifest.listeners.some((listener) => listener.event === event)
  const next: Manifest = recorded
    ? manifest
    : { ...manifest, listeners: [...manifest.listeners, { name: event, event }] }
  const targets = [
    eventFilePath(event),
    listenerFilePath(event),
    listenerTestFilePath(event),
    EVENTS_REGISTRY_PATH,
  ]
  const { changes } = await applyGenerated(
    root,
    manifest,
    next,
    targets,
    options,
    io,
    [],
    (current) =>
      current.listeners.some((listener) => listener.event === event) ? listenerFiles(event) : {},
  )
  return changes
}

import { applyGenerated, type GenerateOptions, validateName } from './generate.js'
import { type CliIo, UsageError } from './io.js'
import type { Manifest } from './manifest.js'
import type { PlannedChange } from './plan.js'
import { toPascalCase } from './render.js'
import {
  isDurableObjects,
  MAX_WEBSOCKET_NAME,
  WEBSOCKET_REGISTRY_PATH,
  websocketFilePath,
  websocketFiles,
  websocketRoute,
  websocketsOf,
  websocketTestFilePath,
} from './websocket-templates.js'

export function validateWebsocketName(name: string | undefined): string {
  const valid = validateName('websocket', name)
  if (valid.length > MAX_WEBSOCKET_NAME) {
    throw new UsageError(
      `websocket name "${valid}" is longer than ${MAX_WEBSOCKET_NAME} characters`,
    )
  }
  return valid
}

export async function generateWebsocket(
  root: string,
  manifest: Manifest,
  name: string,
  options: GenerateOptions,
  io: CliIo,
): Promise<{ changes: PlannedChange[]; hints: string[] }> {
  if (!manifest.capabilities.websocket) {
    throw new UsageError('websocket requires websocket. Run: kivo add websocket --provider hono')
  }
  const sockets = websocketsOf(manifest)
  const pascal = toPascalCase(name)
  const clash = sockets.find(
    (socket) => socket.name !== name && toPascalCase(socket.name) === pascal,
  )
  if (clash) {
    throw new UsageError(`websocket "${name}" collides with "${clash.name}" (same identifier)`)
  }
  const recorded = sockets.some((socket) => socket.name === name)
  const next: Manifest = recorded ? manifest : { ...manifest, websockets: [...sockets, { name }] }
  const targets = [websocketFilePath(name), websocketTestFilePath(name), WEBSOCKET_REGISTRY_PATH]
  const { changes } = await applyGenerated(
    root,
    manifest,
    next,
    targets,
    options,
    io,
    [],
    (current) =>
      websocketsOf(current).some((socket) => socket.name === name)
        ? websocketFiles(name, isDurableObjects(current))
        : {},
  )
  return {
    changes,
    hints: [
      `websocket: connect to ${websocketRoute(name)}. Frames are JSON {"type":"join"|"leave"|"publish","room":...}. Publish from app code with getBroadcaster(env) from src/shared/websocket/client`,
    ],
  }
}

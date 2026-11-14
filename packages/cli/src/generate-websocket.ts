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
  guard: boolean | undefined,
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
  const stored = sockets.find((socket) => socket.name === name)
  const guarded = guard ?? stored?.protected ?? false
  if (guarded && !manifest.capabilities.auth) {
    throw new UsageError('--protected requires auth. Run: kivo add auth')
  }
  const entry = { name, ...(guarded ? { protected: true } : {}) }
  const next: Manifest = {
    ...manifest,
    websockets: stored
      ? sockets.map((socket) => (socket.name === name ? entry : socket))
      : [...sockets, entry],
  }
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
        ? websocketFiles(name, isDurableObjects(current), guarded)
        : {},
  )
  return {
    changes,
    hints: [
      ...(guarded
        ? [
            `websocket: ${name} is protected. The upgrade needs the same bearer as protected routes (401 without it) and handlers receive the AuthUser as context.user. Browsers cannot set headers on a WebSocket, so connect from a non-browser client or proxy the upgrade behind your own session`,
          ]
        : []),
      `websocket: connect to ${websocketRoute(name)}. Frames are JSON {"type":"join"|"leave"|"publish","room":...}. Publish from app code with getBroadcaster(env) from src/shared/websocket/client`,
    ],
  }
}

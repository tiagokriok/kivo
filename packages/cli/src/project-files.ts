import { type CapabilityRegistry, capabilities } from './capabilities.js'
import { listenerFiles } from './events-templates.js'
import { httpClientExampleFiles } from './http-templates.js'
import type { Manifest } from './manifest.js'
import { mcpToolFiles } from './mcp-templates.js'
import { jobFiles } from './queue-templates.js'
import { renderManifestFiles } from './render.js'
import { scheduleFiles } from './scheduler-templates.js'
import { recordedStarter } from './templates.js'
import { isDurableObjects, websocketFiles } from './websocket-templates.js'

export type Pin = { version: string; dev: boolean }

export type ProjectRender = {
  // Tracked in `files` of the manifest.
  files: Record<string, string>
  // Written once by `kivo create`, tracked in `starter`.
  starter: Record<string, string>
  // Every package Kivo asks this project to install.
  packages: Record<string, Pin>
}

export type RenderProjectOptions = {
  name: string
  manifest: Manifest
  packageManager?: string
}

// Nothing for a package Kivo names without a version.
function parseSpec(spec: string): Array<[name: string, version: string]> {
  const at = spec.lastIndexOf('@')
  return at > 0 ? [[spec.slice(0, at), spec.slice(at + 1)]] : []
}

function packagesOf(
  manifest: Manifest,
  starterPackageJson: string,
  registry: CapabilityRegistry,
): Record<string, Pin> {
  const starter = JSON.parse(starterPackageJson) as Record<
    'dependencies' | 'devDependencies',
    Record<string, string>
  >
  const pins: Record<string, Pin> = {}
  const add = (specs: Array<[string, string]>, dev: boolean) => {
    for (const [name, version] of specs) pins[name] ??= { version, dev }
  }
  add(Object.entries(starter.dependencies), false)
  add(Object.entries(starter.devDependencies), true)
  const providers = Object.entries(manifest.capabilities).flatMap(
    ([name, { provider }]) => registry[name]?.providers[provider] ?? [],
  )
  for (const provider of providers) {
    const { dependencies, runtimeDependencies, devDependencies, runtimeDevDependencies } = provider
    const { runtime } = manifest
    add([...dependencies, ...(runtimeDependencies?.[runtime] ?? [])].flatMap(parseSpec), false)
    add(
      [...(devDependencies ?? []), ...(runtimeDevDependencies?.[runtime] ?? [])].flatMap(parseSpec),
      true,
    )
  }
  return pins
}

// Files a generator writes once per name. `renderManifestFiles` leaves them out, because no other
// command renders them again.
const namedFiles = (manifest: Manifest): Record<string, string> =>
  Object.assign(
    {},
    ...manifest.jobs.map(({ name }) => jobFiles(name)),
    ...manifest.schedules.map(({ name }) => scheduleFiles(name)),
    ...manifest.listeners.map(({ event }) => listenerFiles(event)),
    ...manifest.httpClients.map(({ name }) => httpClientExampleFiles(name)),
    ...manifest.websockets.map((socket) =>
      websocketFiles(socket.name, isDurableObjects(manifest), socket.protected),
    ),
    ...manifest.mcpTools.map(({ name }) => mcpToolFiles(name)),
  )

// Everything Kivo wrote to a project, as this release writes it. `kivo update` of a later release
// calls this function of an older one to get the original text of a file you edited, so its
// signature and result can only grow.
export function renderProject(
  options: RenderProjectOptions,
  registry: CapabilityRegistry = capabilities,
): ProjectRender {
  const { manifest } = options
  const files = { ...renderManifestFiles(manifest, registry), ...namedFiles(manifest) }
  const starter = recordedStarter(options)
  return {
    files,
    starter: Object.fromEntries(Object.entries(starter).filter(([path]) => !(path in files))),
    packages: packagesOf(manifest, starter['package.json'] ?? '{}', registry),
  }
}

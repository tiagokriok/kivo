import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import {
  type CapabilityRegistry,
  capabilities,
  installedFiles,
  MIDDLEWARE_PATH,
  type Provider,
} from './capabilities.js'
import { DEPLOY_PATHS } from './deploy-docker-templates.js'
import { ENV_PATH, renderEnv } from './env-templates.js'
import { detectFormatter, formatRendered } from './format.js'
import { readIfExists } from './fs-utils.js'
import { applyGenerated, type GenerateOptions } from './generate.js'
import { type CliIo, UsageError } from './io.js'
import type { Manifest } from './manifest.js'
import type { PlannedChange } from './plan.js'
import { addResource, hashContents } from './render.js'
import { installHint } from './set.js'
import { NODE_ENTRY_PATH, nodeIndexTs } from './templates.js'
import { detectPackageManager } from './verify.js'
import {
  isDurableObjects,
  websocketTestFile,
  websocketTestFilePath,
} from './websocket-templates.js'

const MAX_ATTEMPTS = 3

export function requireCapability(
  name: string | undefined,
  registry: CapabilityRegistry = capabilities,
) {
  const available = Object.keys(registry).join(', ')
  if (!name) throw new UsageError(`missing capability (expected: ${available})`)
  const capability = Object.hasOwn(registry, name) ? registry[name] : undefined
  if (!capability) throw new UsageError(`unknown capability "${name}" (expected: ${available})`)
  return capability
}

export function supportedProviders(
  name: string,
  runtime: Manifest['runtime'],
  registry?: CapabilityRegistry,
): string[] {
  return Object.entries(requireCapability(name, registry).providers)
    .filter(([, provider]) => provider.runtimes.includes(runtime))
    .map(([provider]) => provider)
}

export async function promptProvider(
  name: string,
  runtime: Manifest['runtime'],
  flags: { json: boolean; yes: boolean },
  io: CliIo,
): Promise<string> {
  const choices = supportedProviders(name, runtime, io.capabilities)
  const fallback = choices[0]
  if (fallback === undefined) {
    throw new UsageError(`no provider for ${name} supports runtime ${runtime}`)
  }
  if (flags.yes) return fallback
  if (flags.json || !io.isTTY || !io.stdin) {
    throw new UsageError(`missing --provider for ${name} (expected: ${choices.join(', ')})`)
  }
  const rl = createInterface({ input: io.stdin })
  const lines = rl[Symbol.asyncIterator]()
  try {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      io.stdout.write(`Provider (${choices.join('/')}) [${fallback}]: `)
      const line = await lines.next()
      const answer = line.done ? '' : line.value.trim()
      if (answer === '') return fallback
      if (choices.includes(answer)) return answer
      io.stderr.write(`invalid provider "${answer}": expected ${choices.join('/')}\n`)
    }
    throw new UsageError(`no valid provider after ${MAX_ATTEMPTS} attempts`)
  } finally {
    rl.close()
  }
}

function checkRequirements(
  manifest: Manifest,
  name: string,
  provider: Provider,
  registry: CapabilityRegistry = capabilities,
) {
  for (const required of provider.requires?.capabilities ?? []) {
    if (manifest.capabilities[required]) continue
    const choices = Object.hasOwn(registry, required)
      ? supportedProviders(required, manifest.runtime, registry)
      : []
    const flag = choices.length === 1 ? ` --provider ${choices[0]}` : ''
    throw new UsageError(`${name} requires ${required}. Run: kivo add ${required}${flag}`)
  }
  const validation = provider.requires?.validation
  if (validation && manifest.validation !== validation) {
    throw new UsageError(
      `${name} requires validation ${validation}. Run: kivo set validation ${validation}`,
    )
  }
  const resourceValidation = provider.requires?.resourceValidation
  if (resourceValidation) {
    const offender = Object.entries(manifest.modules).find(
      ([, entry]) => entry.resource && entry.resource.validation !== resourceValidation,
    )
    if (offender) {
      throw new UsageError(
        `${name} requires validation ${resourceValidation} on every resource, but ${offender[0]} uses ${offender[1].resource?.validation}. Run: kivo remove module ${offender[0]}`,
      )
    }
  }
}

function renameDbResources(manifest: Manifest): Manifest {
  return Object.entries(manifest.modules).reduce(
    (acc, [module, entry]) =>
      entry.resource?.adapter === 'db' ? addResource(acc, module, entry.resource) : acc,
    manifest,
  )
}

async function wiringHint(root: string): Promise<string | null> {
  const app = await readIfExists(join(root, 'src/app.ts'))
  if (app === null || app.includes('middleware.generated')) return null
  return "wire it in src/app.ts: import { applyMiddleware } from './middleware.generated' and start the app with applyMiddleware(new Hono<AppEnv>())"
}

async function adoptStarterEnv(
  root: string,
  manifest: Manifest,
  next: Manifest,
  io: CliIo,
): Promise<Manifest> {
  if (manifest.files[ENV_PATH] || !(ENV_PATH in installedFiles(next, io.capabilities))) {
    return manifest
  }
  const starter = renderEnv(manifest)
  const current = await readIfExists(join(root, ENV_PATH))
  if (current === null) return manifest
  const formatted = await formatRendered(
    await detectFormatter(root),
    root,
    { [ENV_PATH]: starter },
    io,
  )
  if (current !== starter && current !== formatted[ENV_PATH]) return manifest
  return { ...manifest, files: { ...manifest.files, [ENV_PATH]: hashContents(current) } }
}

const NODE_ENTRY_WIRING: Record<string, { provider: string; hint: string }> = {
  scheduler: {
    provider: 'native',
    hint: 'src/index.ts has edits, not wired. Import startScheduler from "./shared/scheduler/client" and call startScheduler() after serve()',
  },
  telemetry: {
    provider: 'otel',
    hint: 'src/index.ts has edits, not wired. Import startTelemetry from "./shared/telemetry/client" and call startTelemetry() before serve()',
  },
  websocket: {
    provider: 'hono',
    hint: 'src/index.ts has edits, not wired. Import websocketServer from "./shared/websocket/client" and pass it to serve() as websocket: { server: websocketServer }',
  },
}

async function nodeEntryState(
  root: string,
  manifest: Manifest,
  io: CliIo,
  adding: { name: string; provider: string },
): Promise<{ wired: boolean; manifest: Manifest }> {
  const current = await readIfExists(join(root, NODE_ENTRY_PATH))
  if (current === null) return { wired: false, manifest }
  const withCapability = {
    ...manifest,
    capabilities: { ...manifest.capabilities, [adding.name]: { provider: adding.provider } },
  }
  const starters = { start: nodeIndexTs(manifest), wired: nodeIndexTs(withCapability) }
  const formatted = await formatRendered(await detectFormatter(root), root, starters, io)
  const recorded = manifest.files[NODE_ENTRY_PATH]
  const unedited =
    [starters.start, starters.wired, formatted.start, formatted.wired].includes(current) ||
    recorded === hashContents(current)
  if (!unedited) return { wired: false, manifest }
  return {
    wired: true,
    manifest: {
      ...manifest,
      files: { ...manifest.files, [NODE_ENTRY_PATH]: hashContents(current) },
    },
  }
}

export async function addCapability(
  root: string,
  manifest: Manifest,
  name: string,
  providerName: string,
  options: GenerateOptions,
  io: CliIo,
): Promise<{ changes: PlannedChange[]; message: string; hints: string[]; warnings: string[] }> {
  const capability = requireCapability(name, io.capabilities)
  const provider = Object.hasOwn(capability.providers, providerName)
    ? capability.providers[providerName]
    : undefined
  if (!provider) {
    throw new UsageError(
      `unknown provider "${providerName}" for ${name} (expected: ${Object.keys(capability.providers).join(', ')})`,
    )
  }
  if (!provider.runtimes.includes(manifest.runtime)) {
    throw new UsageError(
      `provider "${providerName}" for ${name} is not supported on runtime ${manifest.runtime}`,
    )
  }
  checkRequirements(manifest, name, provider, io.capabilities)
  const current = manifest.capabilities[name]?.provider
  const hints = [
    await installHint(root, [
      ...provider.dependencies,
      ...(provider.runtimeDependencies?.[manifest.runtime] ?? []),
    ]),
    await installHint(
      root,
      [
        ...(provider.devDependencies ?? []),
        ...(provider.runtimeDevDependencies?.[manifest.runtime] ?? []),
      ],
      true,
    ),
    await wiringHint(root),
  ].filter((hint): hint is string => hint !== null)
  const packageManager = await detectPackageManager(root)
  const providerOptions = await provider.options?.(root, packageManager)
  const installed = { provider: providerName, ...(providerOptions && { options: providerOptions }) }
  const swapped: Manifest = {
    ...manifest,
    capabilities: { ...manifest.capabilities, [name]: installed },
  }
  hints.push(...(provider.hints?.(packageManager, swapped) ?? []))
  if (current && current !== providerName) {
    hints.push(...(capability.providers[current]?.removalHints ?? []))
  }
  const next = name === 'db' && current !== providerName ? renameDbResources(swapped) : swapped
  const targets = [MIDDLEWARE_PATH, ...Object.keys(installedFiles(next, io.capabilities))].filter(
    (path) => name === 'deploy' || !DEPLOY_PATHS.includes(path),
  )
  let adopted = await adoptStarterEnv(root, manifest, next, io)
  const warnings: string[] = []
  let wireEntry = false
  const wiring = Object.hasOwn(NODE_ENTRY_WIRING, name) ? NODE_ENTRY_WIRING[name] : undefined
  if (wiring && manifest.runtime === 'node') {
    const entry = await nodeEntryState(root, adopted, io, { name, provider: wiring.provider })
    adopted = entry.manifest
    wireEntry = entry.wired
    if (!wireEntry && (await readIfExists(join(root, NODE_ENTRY_PATH))) !== null) {
      warnings.push(wiring.hint)
    }
  }
  if (wireEntry) targets.push(NODE_ENTRY_PATH)
  const swappingSockets = name === 'websocket' && current !== undefined && current !== providerName
  const socketTests = (m: Manifest): Record<string, string> =>
    swappingSockets
      ? Object.fromEntries(
          m.websockets.map((socket) => [
            websocketTestFilePath(socket.name),
            websocketTestFile(socket.name, isDurableObjects(m)),
          ]),
        )
      : {}
  if (swappingSockets) targets.push(...Object.keys(socketTests(next)))
  const { changes, softSkipped } = await applyGenerated(
    root,
    adopted,
    { ...next, files: adopted.files },
    targets,
    options,
    io,
    Object.keys(socketTests(next)),
    (current): Record<string, string> => ({
      ...(wireEntry ? { [NODE_ENTRY_PATH]: nodeIndexTs(current) } : {}),
      ...socketTests(current),
    }),
  )
  if (softSkipped.length > 0) {
    hints.push(
      `websocket: kept edited ${softSkipped.join(', ')}; they were generated for ${current} and need ${providerName} rooms. Regenerate them (delete, then kivo g websocket <name>) or adapt them by hand`,
    )
  }
  if (changes.some((change) => change.type === 'conflict')) {
    return { changes, message: '', hints, warnings }
  }
  const written = changes.some((change) => change.type !== 'skip' && change.type !== 'keep')
  if (current === providerName && !written) {
    return {
      changes,
      message: `${name} is already installed with ${providerName}`,
      hints,
      warnings,
    }
  }
  const what = current ? `${name} from ${current} to ${providerName}` : `${name} (${providerName})`
  const verbs = !current
    ? ['add', 'added']
    : current === providerName
      ? ['restore', 'restored']
      : ['swap', 'swapped']
  const verb = options.dryRun ? `would ${verbs[0]}` : verbs[1]
  return { changes, message: `${verb} ${what}`, hints, warnings }
}

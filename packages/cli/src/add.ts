import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { type CapabilityRegistry, capabilities, MIDDLEWARE_PATH } from './capabilities.js'
import { readIfExists } from './fs-utils.js'
import { applyGenerated, type GenerateOptions } from './generate.js'
import { type CliIo, UsageError } from './io.js'
import { MANIFEST_PATH, type Manifest } from './manifest.js'
import type { PlannedChange } from './plan.js'
import { installHint } from './set.js'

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
  interactive: boolean,
  io: CliIo,
): Promise<string> {
  const choices = supportedProviders(name, runtime, io.capabilities)
  if (choices.length === 0) {
    throw new UsageError(`no provider for ${name} supports runtime ${runtime}`)
  }
  if (!interactive || !io.isTTY || !io.stdin) {
    throw new UsageError(`missing --provider for ${name} (expected: ${choices.join(', ')})`)
  }
  const fallback = choices[0] as string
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

async function wiringHint(root: string): Promise<string | null> {
  const app = await readIfExists(join(root, 'src/app.ts'))
  if (app === null || app.includes('middleware.generated')) return null
  return "wire it in src/app.ts: import { applyMiddleware } from './middleware.generated' and start the app with applyMiddleware(new Hono<AppEnv>())"
}

export async function addCapability(
  root: string,
  manifest: Manifest,
  name: string,
  providerName: string,
  options: GenerateOptions,
  io: CliIo,
): Promise<{ changes: PlannedChange[]; message: string }> {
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
  const hints = [await installHint(root, provider.dependencies), await wiringHint(root)]
  const withHints = (message: string) => [message, ...hints.filter(Boolean)].join('\n')
  const current = manifest.capabilities[name]?.provider
  if (current === providerName) {
    return {
      changes: [
        { type: 'skip', path: MANIFEST_PATH, reason: `${name} already uses ${providerName}` },
      ],
      message: withHints(`${name} is already installed with ${providerName}`),
    }
  }
  const next: Manifest = {
    ...manifest,
    capabilities: { ...manifest.capabilities, [name]: { provider: providerName } },
  }
  const { changes } = await applyGenerated(root, manifest, next, [MIDDLEWARE_PATH], options, io)
  const what = current ? `${name} from ${current} to ${providerName}` : `${name} (${providerName})`
  const verbs = current ? ['swap', 'swapped'] : ['add', 'added']
  const blocked = changes.some((change) => change.type === 'conflict')
  if (blocked) return { changes, message: '' }
  return {
    changes,
    message: withHints(`${options.dryRun ? `would ${verbs[0]}` : verbs[1]} ${what}`),
  }
}

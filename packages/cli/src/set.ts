import type { z } from 'zod'
import { type CapabilityRegistry, capabilities } from './capabilities.js'
import { readPackageJson } from './fs-utils.js'
import { type CliIo, UsageError } from './io.js'
import {
  MANIFEST_PATH,
  type Manifest,
  manifestSchema,
  resourceAdapters,
  runtimes,
} from './manifest.js'
import type { PlannedChange } from './plan.js'
import { applyPlan } from './project.js'
import { hashContents } from './render.js'
import { detectPackageManager } from './verify.js'
import { cliVersion } from './version.js'

const validationSchema = manifestSchema.shape.validation
const ZOD_PACKAGES = ['zod', '@hono/zod-validator']

export function parseValidation(value: string | undefined): z.infer<typeof validationSchema> {
  const parsed = validationSchema.safeParse(value)
  if (!parsed.success) {
    throw new UsageError(
      value === undefined
        ? 'missing validation value (expected: zod, none)'
        : `invalid validation "${value}" (expected: zod, none)`,
    )
  }
  return parsed.data
}

export function parseRuntime(value: string | undefined): Manifest['runtime'] {
  const parsed = runtimes.safeParse(value)
  if (!parsed.success) {
    throw new UsageError(
      value === undefined
        ? 'missing runtime value (expected: cloudflare-workers, node)'
        : `invalid runtime "${value}" (expected: cloudflare-workers, node)`,
    )
  }
  return parsed.data
}

export function parseAdapter(value: string): z.infer<typeof resourceAdapters> {
  const parsed = resourceAdapters.safeParse(value)
  if (!parsed.success) {
    throw new UsageError(`invalid adapter "${value}" (expected: memory, db)`)
  }
  return parsed.data
}

const serialize = (manifest: Manifest) => `${JSON.stringify(manifest, null, 2)}\n`

const packageName = (spec: string) => spec.replace(/(?<=.)@.*$/, '')

export async function installHint(
  root: string,
  packages: string[],
  dev = false,
): Promise<string | null> {
  const pkg = (await readPackageJson(root)) as {
    dependencies?: Record<string, unknown>
    devDependencies?: Record<string, unknown>
  } | null
  const installed = { ...pkg?.devDependencies, ...pkg?.dependencies }
  if (packages.every((spec) => packageName(spec) in installed)) return null
  return `install: ${await detectPackageManager(root)} add ${dev ? '-D ' : ''}${packages.join(' ')}`
}

export async function hint(
  root: string,
  validation: Manifest['validation'],
): Promise<string | null> {
  if (validation === 'none') return 'existing zod dependencies can be removed if unused'
  return installHint(root, ZOD_PACKAGES)
}

function assertNoRequirement(
  manifest: Manifest,
  validation: Manifest['validation'],
  registry: CapabilityRegistry = capabilities,
) {
  for (const [name, installed] of Object.entries(manifest.capabilities)) {
    const required = Object.hasOwn(registry, name)
      ? registry[name]?.providers[installed.provider]?.requires?.validation
      : undefined
    if (required && required !== validation) {
      throw new UsageError(
        `${name} requires validation ${required}. Cannot set validation ${validation} while ${name} is installed`,
      )
    }
  }
}

export async function setValidation(
  root: string,
  manifest: Manifest,
  validation: Manifest['validation'],
  dryRun: boolean,
  io: CliIo,
): Promise<{ changes: PlannedChange[]; message: string }> {
  if (validation !== 'zod') assertNoRequirement(manifest, validation, io.capabilities)
  const hinted = await hint(root, validation)
  const withHint = (message: string) => (hinted ? `${message}\n${hinted}` : message)
  if (manifest.validation === validation) {
    return {
      changes: [{ type: 'skip', path: MANIFEST_PATH, reason: `already ${validation}` }],
      message: withHint(`validation is already ${validation}`),
    }
  }
  const next = { ...manifest, kivo: await cliVersion(), validation }
  const change: PlannedChange = {
    type: 'update',
    path: MANIFEST_PATH,
    expectedSha256: hashContents(serialize(manifest)),
    contents: serialize(next),
  }
  if (dryRun) {
    return { changes: [change], message: withHint(`would set validation to ${validation}`) }
  }
  await applyPlan(root, next, [], io)
  return { changes: [change], message: withHint(`validation set to ${validation}`) }
}

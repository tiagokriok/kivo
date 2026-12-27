import { basename, join } from 'node:path'
import { type CapabilityRegistry, capabilities } from './capabilities.js'
import { legacyWorkersEntryFile, WORKERS_ENTRY_PATH } from './entry-handlers-templates.js'
import { detectFormatter, formatRendered } from './format.js'
import { exists, readIfExists, readPackageJson } from './fs-utils.js'
import { applyGenerated, type GenerateOptions } from './generate.js'
import { type CliIo, UsageError } from './io.js'
import { MANIFEST_PATH, type Manifest } from './manifest.js'
import type { PlannedChange } from './plan.js'
import { hashContents } from './render.js'
import { nodeScripts, runtimeFiles, workersScripts } from './templates.js'
import { detectPackageManager } from './verify.js'
import { versions } from './versions.js'

type Runtime = Manifest['runtime']

const NODE_DEPENDENCIES = ['@hono/node-server']
const NODE_DEV_DEPENDENCIES = ['@types/node', 'esbuild', 'tsx']
const WORKERS_DEV_DEPENDENCIES = ['wrangler', '@cloudflare/workers-types']
const PINNED: Record<string, string> = {
  '@hono/node-server': versions.honoNodeServer,
  '@types/node': versions.nodeTypes,
  esbuild: versions.esbuild,
  tsx: versions.tsx,
  wrangler: versions.wrangler,
  '@cloudflare/workers-types': versions.workersTypes,
}
const pin = (names: string[]) => names.map((name) => `${name}@${PINNED[name]}`).join(' ')
const BINDING_KEYS = [
  'kv_namespaces',
  'd1_databases',
  'r2_buckets',
  'vars',
  'durable_objects',
  'services',
  'queues',
  'hyperdrive',
  'ai',
  'vectorize',
  'analytics_engine_datasets',
  'triggers',
  'routes',
]
const NOT_MANAGED_REASON = 'not managed by kivo, differs from starter'
const WRANGLER_PATH = 'wrangler.jsonc'
const TYPEGEN_FILE = 'worker-configuration.d.ts'

type Declared = {
  dependencies?: Record<string, unknown>
  devDependencies?: Record<string, unknown>
}

const quote = (scripts: Record<string, string>, names: string[]) =>
  names.map((name) => `${name}: "${scripts[name]}"`).join(', ')

const packageName = (spec: string) =>
  (spec.startsWith('@') ? spec.slice(0, spec.indexOf('@', 1)) : spec.split('@')[0]) as string

function providerRuntimePackages(
  manifest: Manifest,
  runtime: Runtime,
  registry: CapabilityRegistry,
): { deps: string[]; devDeps: string[] } {
  const providers = Object.entries(manifest.capabilities).flatMap(([name, installed]) => {
    const provider = Object.hasOwn(registry, name)
      ? registry[name]?.providers[installed.provider]
      : undefined
    return provider ? [provider] : []
  })
  return {
    deps: providers.flatMap((provider) => provider.runtimeDependencies?.[runtime] ?? []),
    devDeps: providers.flatMap((provider) => provider.runtimeDevDependencies?.[runtime] ?? []),
  }
}

async function runtimeHints(
  root: string,
  to: Runtime,
  manifest: Manifest,
  registry: CapabilityRegistry,
): Promise<string[]> {
  const pm = await detectPackageManager(root)
  const pkg = (await readPackageJson(root)) as Declared | null
  const declared = { ...pkg?.devDependencies, ...pkg?.dependencies }
  const missing = (names: string[]) => names.filter((name) => !(name in declared))
  const present = (names: string[]) => names.filter((name) => name in declared)
  const node = to === 'node'
  const add = node ? NODE_DEPENDENCIES : []
  const addDev = node ? NODE_DEV_DEPENDENCIES : WORKERS_DEV_DEPENDENCIES
  const drop = node
    ? present(WORKERS_DEV_DEPENDENCIES)
    : present([...NODE_DEPENDENCIES, ...NODE_DEV_DEPENDENCIES])
  const from: Runtime = node ? 'cloudflare-workers' : 'node'
  const wanted = providerRuntimePackages(manifest, to, registry)
  const leaving = providerRuntimePackages(manifest, from, registry)
  const keep = new Set([...wanted.deps, ...wanted.devDeps].map(packageName))
  const missingSpecs = (specs: string[]) => specs.filter((spec) => !(packageName(spec) in declared))
  const addProvider = missingSpecs(wanted.deps)
  const addProviderDev = missingSpecs(wanted.devDeps)
  const dropProvider = [...leaving.deps, ...leaving.devDeps]
    .map(packageName)
    .filter((name) => !keep.has(name) && name in declared)
  const hints = [
    addProvider.length > 0 && `install: ${pm} add ${addProvider.join(' ')}`,
    addProviderDev.length > 0 && `install: ${pm} add -D ${addProviderDev.join(' ')}`,
    dropProvider.length > 0 && `remove: ${pm} remove ${dropProvider.join(' ')}`,
    missing(add).length > 0 && `install: ${pm} add ${pin(missing(add))}`,
    missing(addDev).length > 0 && `install: ${pm} add -D ${pin(missing(addDev))}`,
    drop.length > 0 && `remove: ${pm} remove ${drop.join(' ')}`,
    node
      ? `package.json scripts: set ${quote(nodeScripts, ['dev', 'build', 'start'])}; remove deploy, cf-typegen, postinstall`
      : `package.json scripts: set ${quote(workersScripts, ['dev', 'deploy', 'cf-typegen', 'postinstall'])}; remove build, start`,
    node
      ? 'tsconfig.json: set compilerOptions.types to ["node"] and remove "worker-configuration.d.ts" from include'
      : 'tsconfig.json: set compilerOptions.types to ["@cloudflare/workers-types"] and add "worker-configuration.d.ts" to include',
    node
      ? 'biome.json: set files.includes to ["**", "!dist", "!drizzle"]'
      : 'biome.json: set files.includes to ["**", "!worker-configuration.d.ts", "!drizzle"]',
    node
      ? '.gitignore: add .env, *.db, *.db-journal, *.db-wal, *.db-shm; .wrangler and .dev.vars can be removed'
      : '.gitignore: add .wrangler and .dev.vars; .env can be removed',
    node
      ? (await exists(join(root, TYPEGEN_FILE))) && `delete ${TYPEGEN_FILE} (generated by wrangler)`
      : `after updating scripts and installing, run: ${pm} run cf-typegen (generates ${TYPEGEN_FILE})`,
  ]
  return hints.filter((hint): hint is string => typeof hint === 'string')
}

type ProviderWarning = { text: string; stranded: boolean }

function providerWarnings(
  manifest: Manifest,
  to: Runtime,
  registry: CapabilityRegistry,
): ProviderWarning[] {
  return Object.entries(manifest.capabilities).flatMap(([name, installed]) => {
    const providers = Object.hasOwn(registry, name) ? registry[name]?.providers : undefined
    const provider = providers?.[installed.provider]
    if (!providers || !provider || provider.runtimes.includes(to)) return []
    const alternatives = Object.entries(providers)
      .filter(([, candidate]) => candidate.runtimes.includes(to))
      .map(([candidate]) => candidate)
    const unused = provider.unusedOn?.[to]
    const suggested = provider.runtimeAlternative?.[to] ?? alternatives[0]
    const advice =
      alternatives.length > 0
        ? `. Switch with: kivo add ${name} --provider ${suggested}`
        : unused
          ? `. ${unused}`
          : ''
    return [
      {
        text: `${name} provider "${installed.provider}" does not support ${to}${advice}`,
        stranded: alternatives.length === 0 && !unused,
      },
    ]
  })
}

async function bindingWarnings(root: string): Promise<string[]> {
  const raw = await readIfExists(join(root, WRANGLER_PATH))
  if (raw === null) return []
  const found = BINDING_KEYS.filter((key) => raw.includes(`"${key}"`))
  if (found.length === 0) return []
  return [
    `${WRANGLER_PATH} contains ${found.join(', ')}, which will be lost if it is deleted (--force). Copy them elsewhere first`,
  ]
}

async function projectName(root: string): Promise<string> {
  const name = (await readPackageJson(root))?.name
  return typeof name === 'string' && name !== '' ? name : basename(root)
}

export async function setRuntime(
  root: string,
  manifest: Manifest,
  runtime: Runtime,
  options: GenerateOptions,
  io: CliIo,
): Promise<{ changes: PlannedChange[]; message: string; hints: string[]; warnings: string[] }> {
  const providerIssues = providerWarnings(manifest, runtime, io.capabilities ?? capabilities)
  const warnings = providerIssues.map((issue) => issue.text)
  const stranded = providerIssues.filter((issue) => issue.stranded)
  if (manifest.runtime !== runtime && stranded.length > 0 && !options.force) {
    throw new UsageError(
      `${stranded.map((issue) => issue.text).join('; ')}. Use --force to switch anyway`,
    )
  }
  if (manifest.runtime === runtime) {
    return {
      changes: [{ type: 'skip', path: MANIFEST_PATH, reason: `already ${runtime}` }],
      message: `runtime is already ${runtime}`,
      hints: [],
      warnings,
    }
  }
  const name = await projectName(root)
  const edgeFiles = (target: Manifest) => runtimeFiles({ name, manifest: target })
  const seeded: Manifest = { ...manifest, files: { ...manifest.files } }
  const starter = edgeFiles(manifest)
  const formatter = await detectFormatter(root)
  const formatted = await formatRendered(formatter, root, starter, io)
  const legacy: Record<string, string> = { [WORKERS_ENTRY_PATH]: legacyWorkersEntryFile() }
  const legacyFormatted = await formatRendered(formatter, root, legacy, io)
  const neverManaged = new Set<string>()
  for (const [path, contents] of Object.entries(starter)) {
    if (path in seeded.files) continue
    const current = await readIfExists(join(root, path))
    if (current === null) continue
    const matches =
      current === contents ||
      current === formatted[path] ||
      (path in legacy && (current === legacy[path] || current === legacyFormatted[path]))
    if (!matches) neverManaged.add(path)
    seeded.files[path] = hashContents(matches ? current : contents)
  }
  const next: Manifest = { ...seeded, runtime }
  const applied = await applyGenerated(root, seeded, next, [], options, io, [], edgeFiles)
  const changes = applied.changes.map(
    (change): PlannedChange =>
      change.type === 'conflict' && change.edited && neverManaged.has(change.path)
        ? { ...change, reason: NOT_MANAGED_REASON }
        : change,
  )
  if (runtime === 'node') warnings.push(...(await bindingWarnings(root)))
  const blocked = changes.some((change) => change.type === 'conflict')
  const verb = options.dryRun ? 'would set' : 'set'
  return {
    changes,
    message: blocked ? '' : `${verb} runtime to ${runtime}`,
    hints: blocked
      ? []
      : await runtimeHints(root, runtime, manifest, io.capabilities ?? capabilities),
    warnings,
  }
}

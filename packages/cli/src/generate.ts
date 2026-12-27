import { join } from 'node:path'
import { capabilities } from './capabilities.js'
import { DEPLOY_PATHS } from './deploy-docker-templates.js'
import { d1MigrationHint } from './drizzle-d1-templates.js'
import { dbMigrationHint, dbRemoveHint, dbRequiredHint } from './drizzle-templates.js'
import {
  HANDLERS_PATH,
  hasEntryHandlers,
  legacyWorkersEntryFile,
  WORKERS_ENTRY_PATH,
  workersEntryFile,
} from './entry-handlers-templates.js'
import { detectFormatter, formatRendered } from './format.js'
import { type CliIo, DependencyConflictError, UsageError } from './io.js'
import type { Manifest } from './manifest.js'
import { forceEdited, type PlannedChange, planChanges, planDeletes } from './plan.js'
import { prismaMigrationHint, prismaRemoveHint } from './prisma-templates.js'
import { applyPlan, readIfExists } from './project.js'
import {
  adapterFilePath,
  addBuildingBlock,
  addController,
  addModule,
  addResource,
  type BuildingBlock,
  controllerFilePath,
  controllerImportLine,
  controllerRouteExpression,
  hashContents,
  type ModuleEntry,
  moduleFilePath,
  moduleNamePattern,
  portFilePath,
  REGISTRY_PATH,
  renderManifestFiles,
  reservedIdentifiers,
  reservedTypeNames,
  toPascalCase,
  useCaseFilePath,
} from './render.js'
import { type ResourceConfig, resourceFilePaths } from './render-resource.js'
import { assertNoDrift, assertWithinRoot } from './safety.js'
import { hint } from './set.js'

const WIRE_MANUALLY_REASON = 'edited, wire manually'
export const DEPLOY_EDITED_REASON = 'edited, its template changed'

export type EditedConflict = Extract<PlannedChange, { type: 'conflict' }>

export type GenerateOptions = {
  dryRun: boolean
  force: boolean
  confirm: (edited: EditedConflict[]) => Promise<boolean>
}

export function validateName(kind: string, name: string | undefined): string {
  if (!name) throw new UsageError(`missing ${kind} name`)
  if (!moduleNamePattern.test(name)) {
    throw new UsageError(
      `invalid ${kind} name "${name}": lowercase letters, digits and -, starting with a letter`,
    )
  }
  if (
    reservedIdentifiers.has(name) ||
    reservedTypeNames.has(toPascalCase(name).toLowerCase()) ||
    (kind === 'module' && name === 'health')
  ) {
    throw new UsageError(`reserved ${kind} name "${name}"`)
  }
  return name
}

export const validateModuleName = (name: string | undefined) => validateName('module', name)

function requireModule(manifest: Manifest, name: string): ModuleEntry {
  const entry = Object.hasOwn(manifest.modules, name) ? manifest.modules[name] : undefined
  if (!entry) throw new UsageError(`module "${name}" not found. Run: kivo g module ${name}`)
  return entry
}

function assertNoFactoryCollision(manifest: Manifest, name: string): void {
  if (Object.hasOwn(manifest.modules, name)) return
  const pascal = toPascalCase(name)
  const clash = Object.keys(manifest.modules).find((existing) => toPascalCase(existing) === pascal)
  if (clash) throw new UsageError(`module "${name}" collides with "${clash}" (same factory name)`)
}

async function adoptLegacyEntry(
  root: string,
  manifest: Manifest,
  io: CliIo,
): Promise<{ manifest: Manifest; legacy: Record<string, string>; paths: string[] }> {
  const none = { manifest, legacy: {}, paths: [] }
  if (!hasEntryHandlers(manifest)) return none
  const current = await readIfExists(join(root, WORKERS_ENTRY_PATH))
  if (current === null) return none
  const recordedHash = manifest.files[WORKERS_ENTRY_PATH]
  if (current === workersEntryFile() && recordedHash === hashContents(current)) return none
  const starter = { [WORKERS_ENTRY_PATH]: legacyWorkersEntryFile() }
  const formatted = await formatRendered(await detectFormatter(root), root, starter, io)
  const paths = [WORKERS_ENTRY_PATH, HANDLERS_PATH]
  const recorded = manifest.files[WORKERS_ENTRY_PATH]
  if (recorded !== undefined) {
    const isLegacy = [legacyWorkersEntryFile(), formatted[WORKERS_ENTRY_PATH]].some(
      (contents) => contents !== undefined && hashContents(contents) === recorded,
    )
    return isLegacy ? { manifest, legacy: {}, paths } : none
  }
  const unedited = current === legacyWorkersEntryFile() || current === formatted[WORKERS_ENTRY_PATH]
  const legacy = {
    [WORKERS_ENTRY_PATH]: hashContents(unedited ? current : legacyWorkersEntryFile()),
  }
  return { manifest: { ...manifest, files: { ...manifest.files, ...legacy } }, legacy, paths }
}

type Applied = { changes: PlannedChange[]; softSkipped: string[] }

export async function applyGenerated(
  root: string,
  prev: Manifest,
  withChange: Manifest,
  targets: string[],
  options: GenerateOptions,
  io: CliIo,
  softPaths: string[] = [],
  extras: (manifest: Manifest) => Record<string, string> = () => ({}),
): Promise<Applied> {
  const adopted = await adoptLegacyEntry(root, prev, io)
  prev = adopted.manifest
  targets = [...targets, ...adopted.paths]
  withChange = { ...withChange, files: { ...adopted.legacy, ...withChange.files } }
  await assertWithinRoot(root, Object.keys(prev.files))
  await assertNoDrift(root, prev.files, targets)
  const next = { ...withChange, files: { ...withChange.files } }
  const before = { ...renderManifestFiles(prev, io.capabilities), ...extras(prev) }
  const after = { ...renderManifestFiles(next, io.capabilities), ...extras(next) }
  const raw = Object.fromEntries(
    Object.entries(after).filter(
      ([path, contents]) => before[path] !== contents || targets.includes(path),
    ),
  )
  const paths = Object.keys(raw)
  const goneRaw = Object.fromEntries(Object.entries(before).filter(([path]) => !(path in after)))
  const removed = [
    ...new Set([
      ...Object.keys(goneRaw),
      ...Object.keys(prev.files).filter((path) => !(path in next.files)),
    ]),
  ]
  await assertWithinRoot(root, [...paths, ...removed])
  const formatter = await detectFormatter(root)
  const rendered = await formatRendered(formatter, root, raw, io)
  const goneRendered = await formatRendered(formatter, root, goneRaw, io)
  const readPaths = [...paths, ...removed]
  const reads = await Promise.all(readPaths.map((path) => readIfExists(join(root, path))))
  const disk = Object.fromEntries(readPaths.map((path, index) => [path, reads[index] ?? null]))
  const soft = options.force ? [] : softPaths
  const softSkipped: string[] = []
  const left = new Set<string>()
  const leave = (path: string, reason: string): PlannedChange => {
    left.add(path)
    return { type: 'skip', path, reason }
  }
  let changes = [
    ...planChanges(rendered, prev.files, disk, options.force).map((change): PlannedChange => {
      if (DEPLOY_PATHS.includes(change.path) && !targets.includes(change.path)) {
        if (change.type === 'create' && change.path in prev.files) {
          return leave(change.path, 'you deleted it')
        }
        if (change.type === 'conflict' && change.edited && !options.force) {
          return leave(change.path, DEPLOY_EDITED_REASON)
        }
      }
      if (change.type === 'conflict' && change.edited && soft.includes(change.path)) {
        softSkipped.push(change.path)
        return { type: 'skip', path: change.path, reason: WIRE_MANUALLY_REASON }
      }
      return change
    }),
    ...planDeletes(removed, prev.files, disk, goneRendered),
  ]
  for (const change of changes) {
    if (change.type === 'skip' && !softSkipped.includes(change.path) && !left.has(change.path)) {
      next.files[change.path] = hashContents(rendered[change.path] ?? '')
    }
  }
  const conflicts = changes.filter((change): change is EditedConflict => change.type === 'conflict')
  const forceable = conflicts.length > 0 && conflicts.every((change) => change.edited)
  if (options.force && forceable && !options.dryRun && (await options.confirm(conflicts))) {
    changes = forceEdited(changes, rendered, disk)
  }
  const blocked = changes.some((change) => change.type === 'conflict')
  if (!options.dryRun && !blocked && changes.length > 0) {
    changes = await applyPlan(root, next, changes, io)
  }
  return { changes, softSkipped }
}

export async function generateModule(
  root: string,
  manifest: Manifest,
  name: string,
  options: GenerateOptions,
  io: CliIo,
): Promise<PlannedChange[]> {
  assertNoFactoryCollision(manifest, name)
  const targets = [moduleFilePath(name), REGISTRY_PATH]
  const { changes } = await applyGenerated(
    root,
    manifest,
    addModule(manifest, name),
    targets,
    options,
    io,
  )
  return changes
}

export async function removeModule(
  root: string,
  manifest: Manifest,
  name: string,
  options: GenerateOptions,
  io: CliIo,
): Promise<{ changes: PlannedChange[]; hints: string[] }> {
  if (!Object.hasOwn(manifest.modules, name)) {
    throw new UsageError(`module "${name}" not found`)
  }
  const prefix = `src/modules/${name}/`
  const owned = Object.keys(manifest.files).filter((path) => path.startsWith(prefix))
  const { [name]: _removed, ...modules } = manifest.modules
  const files = Object.fromEntries(
    Object.entries(manifest.files).filter(([path]) => !owned.includes(path)),
  )
  const { changes } = await applyGenerated(
    root,
    manifest,
    { ...manifest, modules, files },
    [REGISTRY_PATH, ...owned],
    options,
    io,
  )
  const dropped = manifest.modules[name]?.resource?.adapter === 'db'
  const prisma = manifest.capabilities.db?.provider === 'prisma'
  return { changes, hints: dropped ? [(prisma ? prismaRemoveHint : dbRemoveHint)(name)] : [] }
}

export function parseTarget(
  kind: string,
  target: string | undefined,
): { module: string; name: string } {
  if (!target) throw new UsageError('missing <module>/<name>')
  const parts = target.split('/')
  if (parts.length !== 2) throw new UsageError(`expected <module>/<name>, got "${target}"`)
  const [module, name] = parts as [string, string]
  return { module: validateName('module', module), name: validateName(kind, name) }
}

export function parseList(kind: string, value: string | undefined): string[] {
  if (value === undefined) return []
  const items = value.split(',').map((item) => validateName(kind, item))
  return [...new Set(items)]
}

function referencedPorts(block: BuildingBlock): string[] {
  switch (block.kind) {
    case 'port':
      return []
    case 'use-case':
      return block.uses
    case 'adapter':
      return block.port ? [block.port] : []
  }
}

const sameSet = (a: string[], b: string[]) =>
  a.length === b.length && a.every((item) => b.includes(item))

function sameDependencies(
  entry: Manifest['modules'][string],
  block: BuildingBlock,
): boolean | undefined {
  switch (block.kind) {
    case 'port':
      return entry.ports.includes(block.name) ? true : undefined
    case 'use-case': {
      const existing = entry.useCases.find((item) => item.name === block.name)
      if (!existing) return undefined
      return sameSet(existing.uses, block.uses)
    }
    case 'adapter': {
      const existing = entry.adapters.find((item) => item.name === block.name)
      if (!existing) return undefined
      return existing.port === block.port
    }
  }
}

function assertNoNameCollision(entry: Manifest['modules'][string], block: BuildingBlock): void {
  const pascal = toPascalCase(block.name)
  const names =
    block.kind === 'port'
      ? entry.ports
      : block.kind === 'use-case'
        ? entry.useCases.map((item) => item.name)
        : entry.adapters.map((item) => item.name)
  const clash = names.find((name) => name !== block.name && toPascalCase(name) === pascal)
  if (clash) {
    throw new UsageError(`${block.kind} "${block.name}" collides with "${clash}" (same type name)`)
  }
  if (block.kind === 'use-case') {
    const taken = new Set([pascal, `${pascal}Deps`])
    const port = block.uses.find((name) => taken.has(toPascalCase(name)))
    if (port) {
      throw new UsageError(`use-case "${block.name}" collides with port "${port}" (same type name)`)
    }
  }
}

const filePathOf = (block: BuildingBlock) =>
  block.kind === 'port'
    ? portFilePath(block.module, block.name)
    : block.kind === 'use-case'
      ? useCaseFilePath(block.module, block.name)
      : adapterFilePath(block.module, block.name)

export async function generateBuildingBlock(
  root: string,
  manifest: Manifest,
  block: BuildingBlock,
  options: GenerateOptions,
  io: CliIo,
): Promise<PlannedChange[]> {
  const entry = requireModule(manifest, block.module)
  for (const port of referencedPorts(block)) {
    if (!entry.ports.includes(port)) {
      throw new UsageError(
        `port "${port}" not found in module "${block.module}". Run: kivo g port ${block.module}/${port}`,
      )
    }
  }
  const same = sameDependencies(entry, block)
  if (same === false) {
    throw new DependencyConflictError(
      `${block.kind} ${block.name} already exists with different dependencies`,
    )
  }
  const targets = [filePathOf(block)]
  if (same !== true) assertNoNameCollision(entry, block)
  const next = same === true ? manifest : addBuildingBlock(manifest, entry, block)
  const { changes } = await applyGenerated(root, manifest, next, targets, options, io)
  return changes
}

export type ControllerResult = { changes: PlannedChange[]; snippet?: string }

export async function generateController(
  root: string,
  manifest: Manifest,
  module: string,
  options: GenerateOptions,
  io: CliIo,
): Promise<ControllerResult> {
  const entry = requireModule(manifest, module)
  if (entry.resource) {
    const reason = 'resource already has a controller'
    return {
      changes: [controllerFilePath(module), moduleFilePath(module)].map(
        (path): PlannedChange => ({ type: 'skip', path, reason }),
      ),
    }
  }
  const modulePath = moduleFilePath(module)
  const { changes, softSkipped } = await applyGenerated(
    root,
    manifest,
    addController(manifest, module),
    [controllerFilePath(module), modulePath],
    options,
    io,
    [modulePath],
  )
  if (!softSkipped.includes(modulePath)) return { changes }
  return {
    changes,
    snippet: `${controllerImportLine(module)}\n${controllerRouteExpression(module)}`,
  }
}

export type ResourceInput = {
  entity?: string
  validation?: Manifest['validation']
  tests: boolean
  crud: boolean
  adapter?: ResourceConfig['adapter']
  protected?: boolean
}

const MAX_RESOURCE_NAME = 40

function resolveResource(manifest: Manifest, name: string, input: ResourceInput): ResourceConfig {
  const existing = Object.hasOwn(manifest.modules, name) ? manifest.modules[name] : undefined
  if (existing && !existing.resource) {
    throw new UsageError(`module "${name}" already exists and is not a resource`)
  }
  const stored = existing?.resource
  const resolved: ResourceConfig = {
    entity: input.entity ? toPascalCase(input.entity) : (stored?.entity ?? toPascalCase(name)),
    validation: input.validation ?? stored?.validation ?? manifest.validation,
    tests: input.tests && (stored?.tests ?? true),
    crud: input.crud || (stored?.crud ?? false),
    adapter: input.adapter ?? stored?.adapter ?? 'memory',
    protected: input.protected ?? stored?.protected ?? false,
  }
  if (
    stored &&
    (stored.entity !== resolved.entity ||
      stored.validation !== resolved.validation ||
      stored.tests !== resolved.tests)
  ) {
    throw new UsageError(
      `resource "${name}" already exists with different options (entity ${stored.entity}, validation ${stored.validation}, tests ${stored.tests})`,
    )
  }
  return resolved
}

function assertResourceValidation(manifest: Manifest, resource: ResourceConfig, io: CliIo) {
  const registry = io.capabilities ?? capabilities
  for (const [name, installed] of Object.entries(manifest.capabilities)) {
    const required = Object.hasOwn(registry, name)
      ? registry[name]?.providers[installed.provider]?.requires?.resourceValidation
      : undefined
    if (required && resource.validation !== required) {
      throw new UsageError(
        `${name} requires validation ${required} on every resource. Cannot use validation ${resource.validation} while ${name} is installed`,
      )
    }
  }
}

export function validateEntityName(name: string): string {
  if (name.length > MAX_RESOURCE_NAME) {
    throw new UsageError(`entity name "${name}" is longer than ${MAX_RESOURCE_NAME} characters`)
  }
  return validateName('entity', name)
}

export async function generateResource(
  root: string,
  manifest: Manifest,
  name: string,
  input: ResourceInput,
  options: GenerateOptions,
  io: CliIo,
): Promise<{ changes: PlannedChange[]; message?: string; hints?: string[] }> {
  if (name.length > MAX_RESOURCE_NAME) {
    throw new UsageError(`resource name "${name}" is longer than ${MAX_RESOURCE_NAME} characters`)
  }
  assertNoFactoryCollision(manifest, name)
  const resource = resolveResource(manifest, name, input)
  if (resource.adapter === 'db' && !manifest.capabilities.db)
    throw new UsageError(dbRequiredHint(manifest.runtime))
  if (resource.protected && !manifest.capabilities.auth) {
    throw new UsageError('--protected requires auth. Run: kivo add auth')
  }
  assertResourceValidation(manifest, resource, io)
  const targets = [
    ...resourceFilePaths(name, resource, manifest.capabilities.db?.provider),
    REGISTRY_PATH,
  ]
  const { changes } = await applyGenerated(
    root,
    manifest,
    addResource(manifest, name, resource),
    targets,
    options,
    io,
  )
  const message = resource.validation === 'zod' ? await hint(root, 'zod') : null
  const migrationHint =
    manifest.capabilities.db?.provider === 'drizzle-d1'
      ? d1MigrationHint
      : manifest.capabilities.db?.provider === 'prisma'
        ? prismaMigrationHint
        : dbMigrationHint
  const hints = resource.adapter === 'db' ? [migrationHint] : []
  return { changes, ...(message ? { message } : {}), ...(hints.length > 0 ? { hints } : {}) }
}

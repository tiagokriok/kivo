import { join } from 'node:path'
import { detectFormatter, formatRendered } from './format.js'
import { type CliIo, DependencyConflictError, UsageError } from './io.js'
import type { Manifest } from './manifest.js'
import { forceEdited, type PlannedChange, planChanges } from './plan.js'
import { applyPlan, readIfExists } from './project.js'
import {
  adapterFilePath,
  addBuildingBlock,
  addController,
  addModule,
  type BuildingBlock,
  controllerFilePath,
  controllerImportLine,
  controllerRouteExpression,
  hashContents,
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
import { assertNoDrift, assertWithinRoot } from './safety.js'

export const WIRE_MANUALLY_REASON = 'edited, wire manually'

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

function assertNoFactoryCollision(manifest: Manifest, name: string): void {
  if (Object.hasOwn(manifest.modules, name)) return
  const pascal = toPascalCase(name)
  const clash = Object.keys(manifest.modules).find((existing) => toPascalCase(existing) === pascal)
  if (clash) throw new UsageError(`module "${name}" collides with "${clash}" (same factory name)`)
}

async function applyGenerated(
  root: string,
  prev: Manifest,
  withChange: Manifest,
  targets: string[],
  options: GenerateOptions,
  io: CliIo,
  wireManually: string[] = [],
): Promise<PlannedChange[]> {
  await assertWithinRoot(root, Object.keys(prev.files))
  await assertNoDrift(root, prev.files, targets)
  const next = { ...withChange, files: { ...withChange.files } }
  const before = renderManifestFiles(prev)
  const after = renderManifestFiles(next)
  const raw = Object.fromEntries(
    Object.entries(after).filter(
      ([path, contents]) => before[path] !== contents || targets.includes(path),
    ),
  )
  const paths = Object.keys(raw)
  await assertWithinRoot(root, paths)
  const rendered = await formatRendered(await detectFormatter(root), root, raw, io)
  const reads = await Promise.all(paths.map((path) => readIfExists(join(root, path))))
  const disk = Object.fromEntries(paths.map((path, index) => [path, reads[index] ?? null]))
  let changes = planChanges(rendered, prev.files, disk).map((change): PlannedChange => {
    if (change.type === 'conflict' && change.edited && wireManually.includes(change.path)) {
      return { type: 'skip', path: change.path, reason: WIRE_MANUALLY_REASON }
    }
    return change
  })
  for (const change of changes) {
    if (change.type === 'skip' && !next.files[change.path]) {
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
  return changes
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
  return applyGenerated(root, manifest, addModule(manifest, name), targets, options, io)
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
  const entry = manifest.modules[block.module]
  if (!entry) {
    throw new UsageError(`module "${block.module}" not found. Run: kivo g module ${block.module}`)
  }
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
  if (same === true) return applyGenerated(root, manifest, manifest, targets, options, io)
  assertNoNameCollision(entry, block)
  return applyGenerated(
    root,
    manifest,
    addBuildingBlock(manifest, entry, block),
    targets,
    options,
    io,
  )
}

export type ControllerResult = { changes: PlannedChange[]; snippet?: string }

export async function generateController(
  root: string,
  manifest: Manifest,
  module: string,
  options: GenerateOptions,
  io: CliIo,
): Promise<ControllerResult> {
  if (!Object.hasOwn(manifest.modules, module)) {
    throw new UsageError(`module "${module}" not found. Run: kivo g module ${module}`)
  }
  const changes = await applyGenerated(
    root,
    manifest,
    addController(manifest, module),
    [controllerFilePath(module)],
    options,
    io,
    [moduleFilePath(module)],
  )
  const unwired = changes.some(
    (change) =>
      change.path === moduleFilePath(module) &&
      change.type === 'skip' &&
      change.reason === WIRE_MANUALLY_REASON,
  )
  if (!unwired) return { changes }
  const snippet = `${controllerImportLine(module)}\n\nreturn new Hono<AppEnv>()${controllerRouteExpression(module)}`
  return { changes, snippet }
}

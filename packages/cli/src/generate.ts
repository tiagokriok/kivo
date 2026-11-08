import { join } from 'node:path'
import { detectFormatter, formatRendered } from './format.js'
import { type CliIo, UsageError } from './io.js'
import type { Manifest } from './manifest.js'
import { forceEdited, type PlannedChange, planChanges } from './plan.js'
import { applyPlan, readIfExists } from './project.js'
import {
  addModule,
  hashContents,
  moduleNamePattern,
  renderManifestFiles,
  reservedModuleNames,
  toPascalCase,
} from './render.js'
import { assertNoDrift, assertWithinRoot } from './safety.js'

export type EditedConflict = Extract<PlannedChange, { type: 'conflict' }>

export type GenerateOptions = {
  dryRun: boolean
  force: boolean
  confirm: (edited: EditedConflict[]) => Promise<boolean>
}

export function validateModuleName(name: string | undefined): string {
  if (!name) throw new UsageError('missing module name')
  if (!moduleNamePattern.test(name)) {
    throw new UsageError(
      `invalid module name "${name}": lowercase letters, digits and -, starting with a letter`,
    )
  }
  if (reservedModuleNames.has(name)) throw new UsageError(`reserved module name "${name}"`)
  return name
}

function assertNoFactoryCollision(manifest: Manifest, name: string): void {
  if (Object.hasOwn(manifest.modules, name)) return
  const pascal = toPascalCase(name)
  const clash = Object.keys(manifest.modules).find((existing) => toPascalCase(existing) === pascal)
  if (clash) throw new UsageError(`module "${name}" collides with "${clash}" (same factory name)`)
}

export async function generateModule(
  root: string,
  manifest: Manifest,
  name: string,
  options: GenerateOptions,
  io: CliIo,
): Promise<PlannedChange[]> {
  assertNoFactoryCollision(manifest, name)
  await assertWithinRoot(root, Object.keys(manifest.files))
  await assertNoDrift(root, manifest.files)
  const withModule = addModule(manifest, name)
  const next = { ...withModule, files: { ...withModule.files } }
  const raw = renderManifestFiles(next)
  await assertWithinRoot(root, Object.keys(raw))
  const rendered = await formatRendered(await detectFormatter(root), root, raw, io)
  const disk: Record<string, string | null> = {}
  for (const path of Object.keys(rendered)) disk[path] = await readIfExists(join(root, path))
  let changes = planChanges(rendered, manifest.files, disk)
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
  if (!options.dryRun && !blocked) return applyPlan(root, next, changes, io)
  return changes
}

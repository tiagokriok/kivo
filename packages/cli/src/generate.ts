import { join } from 'node:path'
import { UsageError } from './io.js'
import type { Manifest } from './manifest.js'
import { type PlannedChange, planChanges } from './plan.js'
import { applyChanges, readIfExists } from './project.js'
import { addModule, moduleNamePattern, renderManifestFiles } from './render.js'

export function validateModuleName(name: string | undefined): string {
  if (!name) throw new UsageError('missing module name')
  if (!moduleNamePattern.test(name)) {
    throw new UsageError(
      `invalid module name "${name}": lowercase letters, digits and -, starting with a letter`,
    )
  }
  return name
}

export async function generateModule(
  root: string,
  manifest: Manifest,
  name: string,
  dryRun: boolean,
): Promise<PlannedChange[]> {
  const next = addModule(manifest, name)
  const rendered = renderManifestFiles(next)
  const disk: Record<string, string | null> = {}
  for (const path of Object.keys(rendered)) disk[path] = await readIfExists(join(root, path))
  const changes = planChanges(rendered, manifest.files, disk)
  const blocked = changes.some((change) => change.type === 'conflict')
  if (!dryRun && !blocked) await applyChanges(root, next, changes)
  return changes
}

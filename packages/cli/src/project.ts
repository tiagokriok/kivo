import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { UsageError } from './io.js'
import { MANIFEST_PATH, type Manifest, manifestSchema } from './manifest.js'
import type { PlannedChange } from './plan.js'
import { hashContents } from './render.js'

export async function readIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export async function findProject(cwd: string): Promise<{ root: string; manifest: Manifest }> {
  let dir = cwd
  while (true) {
    const raw = await readIfExists(join(dir, MANIFEST_PATH))
    if (raw !== null) return { root: dir, manifest: parseManifest(raw) }
    const parent = dirname(dir)
    if (parent === dir) {
      throw new UsageError(
        `not inside a Kivo project (no ${MANIFEST_PATH} found). Run create-kivo first`,
      )
    }
    dir = parent
  }
}

function parseManifest(raw: string): Manifest {
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    throw new UsageError(`invalid ${MANIFEST_PATH}: not valid JSON`)
  }
  const parsed = manifestSchema.safeParse(json)
  if (!parsed.success) throw new UsageError(`invalid ${MANIFEST_PATH}: ${parsed.error.message}`)
  return parsed.data
}

export async function applyChanges(
  root: string,
  next: Manifest,
  changes: PlannedChange[],
): Promise<void> {
  const files = { ...next.files }
  for (const change of changes) {
    if (change.type === 'create' || change.type === 'update') {
      const file = join(root, change.path)
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, change.contents)
      files[change.path] = hashContents(change.contents)
    }
  }
  await writeFile(join(root, MANIFEST_PATH), `${JSON.stringify({ ...next, files }, null, 2)}\n`)
}

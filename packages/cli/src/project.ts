import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { readIfExists } from './fs-utils.js'
import { type CliIo, type Fs, UsageError } from './io.js'
import { MANIFEST_PATH, type Manifest, manifestSchema } from './manifest.js'
import type { PlannedChange } from './plan.js'
import { hashContents } from './render.js'

export { readIfExists }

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

export const APPLY_RACE_REASON = 'changed during apply, retry'

class ApplyConflictError extends Error {
  constructor(
    readonly path: string,
    reason: string,
  ) {
    super(reason)
  }
}

type Writable = Extract<PlannedChange, { type: 'create' | 'update' }>

const isWritable = (change: PlannedChange): change is Writable =>
  change.type === 'create' || change.type === 'update'

export async function applyPlan(
  root: string,
  next: Manifest,
  changes: PlannedChange[],
  io: CliIo,
): Promise<PlannedChange[]> {
  try {
    await applyChanges(root, next, changes, io)
    return changes
  } catch (error) {
    if (!(error instanceof ApplyConflictError)) throw error
    return changes.map((change): PlannedChange => {
      if (change.path === error.path) {
        return { type: 'conflict', path: change.path, reason: error.message, edited: false }
      }
      if (change.type === 'create' || change.type === 'update') {
        return { type: 'skip', path: change.path, reason: 'not applied: conflict' }
      }
      return change
    })
  }
}

async function applyChanges(
  root: string,
  next: Manifest,
  changes: PlannedChange[],
  io: CliIo,
): Promise<void> {
  const fs: Fs = {
    readFile: (path) => readFile(path, 'utf8'),
    writeFile: (path, contents) => writeFile(path, contents),
    rename,
    ...io.fs,
  }
  const writable = changes.filter(isWritable)
  const backups = new Map<string, string>()
  const created: string[] = []
  const createdDirs: string[] = []
  const temps: string[] = []

  const writeAtomic = async (file: string, contents: string) => {
    const temp = `${file}.kivo-tmp-${process.pid}`
    temps.push(temp)
    await fs.writeFile(temp, contents)
    await fs.rename(temp, file)
  }

  for (const change of writable) {
    let current: string | null = null
    try {
      current = await fs.readFile(join(root, change.path))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (change.type === 'create' && current !== null) {
      throw new ApplyConflictError(change.path, APPLY_RACE_REASON)
    }
    if (change.type === 'update') {
      if (current === null || hashContents(current) !== change.expectedSha256) {
        throw new ApplyConflictError(change.path, APPLY_RACE_REASON)
      }
      backups.set(change.path, current)
    }
  }

  const manifestFile = join(root, MANIFEST_PATH)
  const manifestBackup = await readIfExists(manifestFile)

  try {
    for (const change of writable) {
      const file = join(root, change.path)
      const firstDir = await mkdir(dirname(file), { recursive: true })
      if (firstDir) createdDirs.push(firstDir)
      await writeAtomic(file, change.contents)
      if (change.type === 'create') created.push(file)
    }
    const files = { ...next.files }
    for (const change of writable) files[change.path] = hashContents(change.contents)
    await writeAtomic(manifestFile, `${JSON.stringify({ ...next, files }, null, 2)}\n`)
  } catch (error) {
    const unrestored = await rollback()
    const reason = (error as Error).message
    if (unrestored.length > 0) {
      throw new Error(
        `apply failed and ${unrestored.length} file(s) could not be restored: ${unrestored.join(', ')} (${reason})`,
      )
    }
    throw new Error(`apply failed, changes rolled back: ${reason}`)
  }

  async function rollback(): Promise<string[]> {
    const unrestored: string[] = []
    const attempt = async (label: string, step: () => Promise<unknown>) => {
      try {
        await step()
      } catch {
        unrestored.push(label)
      }
    }
    for (const temp of temps) await attempt(temp, () => rm(temp, { force: true }))
    for (const [path, contents] of backups) {
      await attempt(path, () => writeFile(join(root, path), contents))
    }
    for (const file of created) await attempt(file, () => rm(file, { force: true }))
    for (const dir of createdDirs) {
      await attempt(dir, () => rm(dir, { recursive: true, force: true }))
    }
    if (manifestBackup !== null) {
      await attempt(manifestFile, () => writeFile(manifestFile, manifestBackup))
    }
    return unrestored
  }
}

import { mkdir, readFile, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { readIfExists } from './fs-utils.js'
import { type CliIo, type Fs, UsageError } from './io.js'
import { MANIFEST_PATH, type Manifest, manifestSchema } from './manifest.js'
import type { PlannedChange } from './plan.js'
import { hashContents } from './render.js'
import { cliVersion, isNewer } from './version.js'

export { readIfExists }

export async function findProject(cwd: string): Promise<{ root: string; manifest: Manifest }> {
  let dir = cwd
  while (true) {
    const raw = await readIfExists(join(dir, MANIFEST_PATH))
    if (raw !== null) {
      const manifest = parseManifest(raw)
      await assertNotNewer(manifest)
      return { root: dir, manifest }
    }
    const parent = dirname(dir)
    if (parent === dir) {
      throw new UsageError(
        `not inside a Kivo project (no ${MANIFEST_PATH} found). Run kivo create first`,
      )
    }
    dir = parent
  }
}

// Every command renders all installed files again, so an older CLI would silently put back
// the templates a newer one replaced.
async function assertNotNewer({ kivo }: Manifest): Promise<void> {
  const own = await cliVersion()
  if (kivo === undefined || !isNewer(kivo, own)) return
  throw new UsageError(
    `this project was last written by kivo ${kivo} and this is kivo ${own}. Update @kivojs/cli to ${kivo} or later`,
  )
}

function parseManifest(raw: string): Manifest {
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    throw new UsageError(`invalid ${MANIFEST_PATH}: not valid JSON`)
  }
  const parsed = manifestSchema.safeParse(json)
  if (!parsed.success) {
    const newer = parsed.error.issues.some(
      (issue) => issue.code === 'unrecognized_keys' || issue.path[0] === 'version',
    )
    const advice = newer ? 'It was probably written by a newer kivo, update @kivojs/cli. ' : ''
    throw new UsageError(`invalid ${MANIFEST_PATH}: ${advice}${z.prettifyError(parsed.error)}`)
  }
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

const isDelete = (change: PlannedChange): change is Extract<PlannedChange, { type: 'delete' }> =>
  change.type === 'delete'

const MIN_PRUNE_DEPTH = 3

async function pruneEmptyDirs(root: string, deletedPaths: string[]): Promise<void> {
  const dirs = new Set(deletedPaths.map((path) => dirname(path)))
  for (const start of dirs) {
    let dir = start
    while (dir.split('/').length >= MIN_PRUNE_DEPTH) {
      try {
        await rmdir(join(root, dir))
      } catch {
        break
      }
      dir = dirname(dir)
    }
  }
}

export async function applyPlan(
  root: string,
  next: Manifest,
  changes: PlannedChange[],
  io: CliIo,
  // `recorded`: the hashes in `next` are already the ones to keep.
  options: { recorded: boolean } = { recorded: false },
): Promise<PlannedChange[]> {
  try {
    await applyChanges(root, next, changes, io, options)
    return changes
  } catch (error) {
    if (!(error instanceof ApplyConflictError)) throw error
    return changes.map((change): PlannedChange => {
      if (change.path === error.path) {
        return { type: 'conflict', path: change.path, reason: error.message, edited: false }
      }
      if (change.type === 'create' || change.type === 'update' || change.type === 'delete') {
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
  { recorded }: { recorded: boolean },
): Promise<void> {
  const fs: Fs = {
    readFile: (path) => readFile(path, 'utf8'),
    writeFile: (path, contents) => writeFile(path, contents),
    rename,
    unlink,
    ...io.fs,
  }
  const writable = changes.filter(isWritable)
  const deletes = changes.filter(isDelete)
  const backups = new Map<string, string>()
  const deleted = new Map<string, string>()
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

  for (const change of deletes) {
    let current: string | null = null
    try {
      current = await fs.readFile(join(root, change.path))
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') {
        throw new ApplyConflictError(change.path, `cannot read file (${code ?? 'unknown'})`)
      }
    }
    if (current === null || hashContents(current) !== change.expectedSha256) {
      throw new ApplyConflictError(change.path, APPLY_RACE_REASON)
    }
    deleted.set(change.path, current)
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
    for (const change of deletes) await fs.unlink(join(root, change.path))
    const files = { ...next.files }
    if (!recorded) {
      for (const change of deletes) delete files[change.path]
      for (const change of writable) files[change.path] = hashContents(change.contents)
    }
    const stamped = { ...next, kivo: await cliVersion(), files }
    await writeAtomic(manifestFile, `${JSON.stringify(stamped, null, 2)}\n`)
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

  await pruneEmptyDirs(
    root,
    deletes.map((change) => change.path),
  )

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
    for (const [path, contents] of deleted) {
      await attempt(path, async () => {
        await mkdir(dirname(join(root, path)), { recursive: true })
        await writeFile(join(root, path), contents)
      })
    }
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

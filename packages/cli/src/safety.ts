import { lstat, realpath } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { DEPLOY_PATHS } from './deploy-docker-templates.js'
import { DriftError, UsageError } from './io.js'

export async function assertWithinRoot(root: string, paths: string[]): Promise<void> {
  const realRoot = await realpath(root)
  for (const path of paths) {
    const segments = path.split('/')
    if (
      path.startsWith('/') ||
      segments.includes('..') ||
      segments.includes('') ||
      path.includes('\\')
    ) {
      throw new UsageError(`unsafe path "${path}"`)
    }
    let current = root
    for (const segment of segments) {
      current = join(current, segment)
      try {
        await lstat(current)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT') break
        if (code === 'ENOTDIR')
          throw new UsageError(`unsafe path "${path}": parent is not a directory`)
        throw error
      }
      let real: string
      try {
        real = await realpath(current)
      } catch {
        throw new UsageError(`unsafe path "${path}": broken symlink`)
      }
      if (real !== realRoot && !real.startsWith(realRoot + sep)) {
        throw new UsageError(`unsafe path "${path}": resolves outside the project`)
      }
    }
  }
}

export async function assertNoDrift(
  root: string,
  files: Record<string, string>,
  ownTargets: string[] = [],
): Promise<void> {
  const missing: string[] = []
  for (const path of Object.keys(files)) {
    if (ownTargets.includes(path) || DEPLOY_PATHS.includes(path)) continue
    try {
      await lstat(join(root, path))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      missing.push(path)
    }
  }
  if (missing.length > 0) {
    throw new DriftError(
      `manifest lists files missing on disk: ${missing.join(', ')}. Restore them (e.g. git checkout), run \`kivo remove module <name>\` for a module you no longer want, or remove their entries from .kivo/manifest.json`,
    )
  }
}

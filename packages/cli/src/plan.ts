import { unifiedDiff } from './diff.js'
import type { Manifest } from './manifest.js'
import { hashContents } from './render.js'

export type PlannedChange =
  | { type: 'create'; path: string; contents: string }
  | { type: 'update'; path: string; expectedSha256: string; contents: string }
  | { type: 'delete'; path: string; expectedSha256: string }
  | { type: 'skip'; path: string; reason: string }
  | { type: 'conflict'; path: string; reason: string; edited: boolean; diff?: string }

export function planChanges(
  rendered: Record<string, string>,
  recorded: Manifest['files'],
  disk: Record<string, string | null>,
): PlannedChange[] {
  return Object.entries(rendered).map(([path, contents]): PlannedChange => {
    const current = disk[path]
    if (current === null || current === undefined) return { type: 'create', path, contents }
    const expectedSha256 = recorded[path]
    if (!expectedSha256) {
      if (current === contents) return { type: 'skip', path, reason: 'adopted existing file' }
      return {
        type: 'conflict',
        path,
        reason: 'file exists and is not managed by kivo',
        edited: false,
      }
    }
    if (hashContents(current) !== expectedSha256) {
      return {
        type: 'conflict',
        path,
        reason: 'file was edited since kivo generated it',
        edited: true,
        diff: unifiedDiff(path, current, contents),
      }
    }
    if (current === contents) return { type: 'skip', path, reason: 'up to date' }
    return { type: 'update', path, expectedSha256, contents }
  })
}

export function planDeletes(
  paths: string[],
  recorded: Manifest['files'],
  disk: Record<string, string | null>,
  expected: Record<string, string>,
): PlannedChange[] {
  return paths.flatMap((path): PlannedChange[] => {
    const current = disk[path]
    if (current === null || current === undefined) return []
    const recordedHash = recorded[path]
    if (recordedHash === undefined) {
      if (current === expected[path]) {
        return [{ type: 'delete', path, expectedSha256: hashContents(current) }]
      }
      return [
        {
          type: 'conflict',
          path,
          reason: 'file exists and is not managed by kivo',
          edited: false,
        },
      ]
    }
    if (hashContents(current) !== recordedHash) {
      return [
        {
          type: 'conflict',
          path,
          reason: 'file was edited since kivo generated it',
          edited: true,
          diff: unifiedDiff(path, current, ''),
        },
      ]
    }
    return [{ type: 'delete', path, expectedSha256: recordedHash }]
  })
}

export function forceEdited(
  changes: PlannedChange[],
  rendered: Record<string, string>,
  disk: Record<string, string | null>,
): PlannedChange[] {
  return changes.map((change): PlannedChange => {
    if (change.type !== 'conflict' || !change.edited) return change
    if (!(change.path in rendered)) {
      return {
        type: 'delete',
        path: change.path,
        expectedSha256: hashContents(disk[change.path] ?? ''),
      }
    }
    return {
      type: 'update',
      path: change.path,
      expectedSha256: hashContents(disk[change.path] ?? ''),
      contents: rendered[change.path] ?? '',
    }
  })
}

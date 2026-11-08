import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const makeTempDir = useTempDirs()

async function makeProject() {
  const cwd = await makeTempDir()
  await runCli(['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git'], { cwd })
  const root = join(cwd, 'my-api')
  await runCli(['kivo', 'g', 'module', 'users'], { cwd: root })
  await runCli(['kivo', 'g', 'module', 'posts'], { cwd: root })
  await runCli(['kivo', 'g', 'port', 'users/clock'], { cwd: root })
  return root
}

const kivo = (root: string, ...args: string[]) => runCli(['kivo', ...args], { cwd: root })
const manifestOf = async (root: string) =>
  JSON.parse(await readFile(join(root, '.kivo/manifest.json'), 'utf8'))
const moduleFile = 'src/modules/users/users.module.ts'
const portFile = 'src/modules/users/domain/ports/clock.port.ts'

async function snapshotDir(dir: string, prefix = ''): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
    const rel = `${prefix}${entry.name}`
    if (entry.isDirectory()) {
      out[`${rel}/`] = ''
      Object.assign(out, await snapshotDir(dir, `${rel}/`))
    } else out[rel] = await readFile(join(dir, rel), 'utf8')
  }
  return out
}

describe('remove module', () => {
  it('deletes intact files, updates registry and manifest', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'remove', 'module', 'users')

    expect(result.code).toBe(0)
    expect(result.stdout).toContain(`delete ${moduleFile}`)
    expect(result.stdout).toContain(`delete ${portFile}`)
    expect(existsSync(join(root, 'src/modules/users'))).toBe(false)
    expect(existsSync(join(root, 'src/modules/posts/posts.module.ts'))).toBe(true)
    const registry = await readFile(join(root, 'src/modules.generated.ts'), 'utf8')
    expect(registry).not.toContain('users')
    expect(registry).toContain('posts')
    const manifest = await manifestOf(root)
    expect(Object.keys(manifest.modules)).toEqual(['posts'])
    expect(Object.keys(manifest.files).some((path) => path.includes('modules/users/'))).toBe(false)
  })

  it('deletes the controller file too', async () => {
    const root = await makeProject()
    await kivo(root, 'g', 'controller', 'users')
    const controller = 'src/modules/users/adapters/inbound/users.controller.ts'
    expect(existsSync(join(root, controller))).toBe(true)

    const result = await kivo(root, 'remove', 'module', 'users')

    expect(result.code).toBe(0)
    expect(result.stdout).toContain(`delete ${controller}`)
    expect(existsSync(join(root, 'src/modules/users'))).toBe(false)
    expect((await manifestOf(root)).modules.users).toBeUndefined()
  })

  it('exits 2 when the module is gone or unknown', async () => {
    const root = await makeProject()
    await kivo(root, 'remove', 'module', 'users')

    const again = await kivo(root, 'remove', 'module', 'users')

    expect(again.code).toBe(2)
    expect(again.stderr).toContain('not found')
    expect((await kivo(root, 'remove', 'module')).code).toBe(2)
    expect((await kivo(root, 'remove', 'thing', 'users')).code).toBe(2)
  })

  it('exits 3 with a diff and deletes nothing when a file was edited', async () => {
    const root = await makeProject()
    await writeFile(join(root, portFile), 'export type Clock = { now(): Date }\n')
    const before = await snapshotDir(root)

    const result = await kivo(root, 'remove', 'module', 'users')

    expect(result.code).toBe(3)
    expect(result.stdout).toContain(`conflict ${portFile}`)
    expect(result.stdout).toContain('-export type Clock = { now(): Date }')
    expect(await snapshotDir(root)).toEqual(before)
  })

  it('--force --yes deletes edited files too', async () => {
    const root = await makeProject()
    await writeFile(join(root, portFile), 'export type Clock = { now(): Date }\n')

    const result = await kivo(root, 'remove', 'module', 'users', '--force', '--yes')

    expect(result.code).toBe(0)
    expect(existsSync(join(root, 'src/modules/users'))).toBe(false)
    expect(Object.keys((await manifestOf(root)).modules)).toEqual(['posts'])
  })

  it('--force without confirmation in non-TTY deletes nothing', async () => {
    const root = await makeProject()
    await writeFile(join(root, portFile), 'x\n')
    const before = await snapshotDir(root)

    const result = await kivo(root, 'remove', 'module', 'users', '--force')

    expect(result.code).toBe(3)
    expect(await snapshotDir(root)).toEqual(before)
  })

  it('never deletes hand-written files and keeps their directory', async () => {
    const root = await makeProject()
    const mine = join(root, 'src/modules/users/domain/ports/mine.ts')
    await writeFile(mine, 'export const mine = 1\n')

    const result = await kivo(root, 'remove', 'module', 'users')

    expect(result.code).toBe(0)
    expect(await readFile(mine, 'utf8')).toBe('export const mine = 1\n')
    expect(existsSync(join(root, moduleFile))).toBe(false)
    expect(existsSync(join(root, portFile))).toBe(false)
    expect(existsSync(join(root, 'src/modules/posts'))).toBe(true)
  })

  it('does not treat already-missing module files as drift', async () => {
    const root = await makeProject()
    await rm(join(root, portFile))

    const result = await kivo(root, 'remove', 'module', 'users')

    expect(result.code).toBe(0)
    expect(existsSync(join(root, moduleFile))).toBe(false)
    const files = Object.keys((await manifestOf(root)).files)
    expect(files.some((path) => path.includes('users'))).toBe(false)
  })

  it('deletes an unmanaged but identical rendered module file and conflicts on a different one', async () => {
    const root = await makeProject()
    const manifest = await manifestOf(root)
    delete manifest.files[moduleFile]
    await writeFile(join(root, '.kivo/manifest.json'), JSON.stringify(manifest))
    const before = await snapshotDir(root)

    const removed = await kivo(root, 'remove', 'module', 'users', '--dry-run')
    expect(removed.stdout).toContain(`delete ${moduleFile}`)

    await writeFile(join(root, moduleFile), 'export const mine = 1\n')
    const conflict = await kivo(root, 'remove', 'module', 'users', '--force', '--yes')
    expect(conflict.code).toBe(3)
    expect(Object.keys(await snapshotDir(root)).length).toBe(Object.keys(before).length)

    await writeFile(join(root, moduleFile), before[moduleFile] as string)
    expect((await kivo(root, 'remove', 'module', 'users')).code).toBe(0)
    expect(existsSync(join(root, 'src/modules/users'))).toBe(false)
  })

  it('keeps pre-existing empty directories that held no deleted file', async () => {
    const root = await makeProject()
    await mkdir(join(root, 'src/modules/users/empty'), { recursive: true })
    await mkdir(join(root, 'src/modules/posts/empty'), { recursive: true })

    const result = await kivo(root, 'remove', 'module', 'users')

    expect(result.code).toBe(0)
    expect(existsSync(join(root, 'src/modules/users/empty'))).toBe(true)
    expect(existsSync(join(root, 'src/modules/posts/empty'))).toBe(true)
    expect(existsSync(join(root, moduleFile))).toBe(false)
  })

  it('exits 3 when a module file cannot be read at apply time', async () => {
    const root = await makeProject()
    const before = await snapshotDir(root)

    const result = await runCli(['kivo', 'remove', 'module', 'users'], {
      cwd: root,
      fs: {
        readFile: async (path) => {
          if (path.endsWith('clock.port.ts')) {
            throw Object.assign(new Error('denied'), { code: 'EACCES' })
          }
          return readFile(path, 'utf8')
        },
      },
    })

    expect(result.code).toBe(3)
    expect(result.stdout).toContain('conflict src/modules/users/domain/ports/clock.port.ts')
    expect(await snapshotDir(root)).toEqual(before)
  })

  it('still reports drift for files of other modules', async () => {
    const root = await makeProject()
    await rm(join(root, 'src/modules/posts/posts.module.ts'))

    expect((await kivo(root, 'remove', 'module', 'users')).code).toBe(4)
  })

  it('--dry-run lists deletes and changes nothing', async () => {
    const root = await makeProject()
    const before = await snapshotDir(root)

    const result = await kivo(root, 'remove', 'module', 'users', '--dry-run')

    expect(result.code).toBe(0)
    expect(result.stdout).toContain(`delete ${moduleFile}`)
    expect(await snapshotDir(root)).toEqual(before)
  })

  it('--json prints a pure envelope', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'remove', 'module', 'users', '--json')

    expect(result.code).toBe(0)
    const json = result.json as { ok: boolean; changes: { type: string; path: string }[] }
    expect(json.ok).toBe(true)
    expect(json.changes).toContainEqual(
      expect.objectContaining({ type: 'delete', path: moduleFile }),
    )
    expect(result.stderr).toBe('')
  })

  it('rolls back when a delete fails midway', async () => {
    const root = await makeProject()
    const before = await snapshotDir(root)
    let unlinks = 0

    const result = await runCli(['kivo', 'remove', 'module', 'users'], {
      cwd: root,
      fs: {
        unlink: async (path) => {
          unlinks += 1
          if (unlinks === 2) throw new Error('busy')
          await rm(path)
        },
      },
    })

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('busy')
    expect(await snapshotDir(root)).toEqual(before)
  })

  it('rolls back deletes when the manifest write fails', async () => {
    const root = await makeProject()
    const before = await snapshotDir(root)

    const result = await runCli(['kivo', 'remove', 'module', 'users'], {
      cwd: root,
      fs: {
        rename: async (_from, to) => {
          if (to.endsWith('manifest.json')) throw new Error('rename failed')
        },
      },
    })

    expect(result.code).toBe(1)
    expect(await snapshotDir(root)).toEqual(before)
  })

  it('conflicts when a file is edited between plan and apply', async () => {
    const root = await makeProject()
    const result = await runCli(['kivo', 'remove', 'module', 'users'], {
      cwd: root,
      fs: {
        readFile: async (path) => {
          if (path.endsWith('clock.port.ts')) await writeFile(path, 'edited\n')
          return readFile(path, 'utf8')
        },
      },
    })

    expect(result.code).toBe(3)
    expect(await readFile(join(root, portFile), 'utf8')).toBe('edited\n')
    expect(existsSync(join(root, moduleFile))).toBe(true)
  })
})

describe('set validation', () => {
  it('updates only the manifest validation', async () => {
    const root = await makeProject()
    const before = await snapshotDir(root)
    const manifestBefore = await manifestOf(root)

    const result = await kivo(root, 'set', 'validation', 'none')

    expect(result.code).toBe(0)
    const manifestAfter = await manifestOf(root)
    expect(manifestAfter.validation).toBe('none')
    expect({ ...manifestAfter, validation: manifestBefore.validation }).toEqual(manifestBefore)
    const after = await snapshotDir(root)
    expect({ ...after, '.kivo/manifest.json': '' }).toEqual({
      ...before,
      '.kivo/manifest.json': '',
    })

    expect((await kivo(root, 'set', 'validation', 'zod')).code).toBe(0)
    expect((await manifestOf(root)).validation).toBe('zod')
  })

  it('is a no-op with exit 0 for the same value', async () => {
    const root = await makeProject()
    const before = await snapshotDir(root)

    const result = await kivo(root, 'set', 'validation', 'zod')

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('already')
    expect(await snapshotDir(root)).toEqual(before)
  })

  it('exits 2 for invalid or missing values', async () => {
    const root = await makeProject()

    expect((await kivo(root, 'set', 'validation', 'valibot')).code).toBe(2)
    expect((await kivo(root, 'set', 'validation')).code).toBe(2)
    expect((await kivo(root, 'set', 'color', 'zod')).code).toBe(2)
    expect((await manifestOf(root)).validation).toBe('zod')
  })

  it('--json prints a pure envelope with the change', async () => {
    const root = await makeProject()

    const changed = await kivo(root, 'set', 'validation', 'none', '--json')
    const same = await kivo(root, 'set', 'validation', 'none', '--json')

    const types = (r: { json?: unknown }) =>
      (r.json as { changes: { type: string; path: string; reason?: string }[] }).changes.map(
        ({ type, path, reason }) => ({ type, path, reason }),
      )
    expect(changed.code).toBe(0)
    expect(changed.stderr).toBe('')
    expect(types(changed)).toEqual([
      { type: 'update', path: '.kivo/manifest.json', reason: undefined },
    ])
    expect(types(same)).toEqual([
      { type: 'skip', path: '.kivo/manifest.json', reason: 'already none' },
    ])
  })

  it('--dry-run prints the change and writes nothing', async () => {
    const root = await makeProject()
    const before = await snapshotDir(root)

    const result = await kivo(root, 'set', 'validation', 'none', '--dry-run')

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('update .kivo/manifest.json')
    expect(await snapshotDir(root)).toEqual(before)
  })

  it.each(['--verify', '--force'])('rejects %s', async (flag) => {
    const root = await makeProject()
    expect((await kivo(root, 'set', 'validation', 'none', flag)).code).toBe(2)
    expect((await kivo(root, 'set', 'validation', 'none', '--uses', 'a')).code).toBe(2)
    expect((await kivo(root, 'set', 'validation', 'none', '--port', 'a')).code).toBe(2)
    expect((await manifestOf(root)).validation).toBe('zod')
  })

  it('hints how to install zod when package.json lacks it', async () => {
    const root = await makeProject()
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ packageManager: 'pnpm@10.0.0', dependencies: {} }),
    )
    await kivo(root, 'set', 'validation', 'none')

    const result = await kivo(root, 'set', 'validation', 'zod')

    expect(result.stdout).toContain('install: pnpm add zod @hono/zod-validator')
  })

  it('does not hint when zod deps are present and hints removal for none', async () => {
    const root = await makeProject()
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { zod: '1', '@hono/zod-validator': '1' } }),
    )

    const same = await kivo(root, 'set', 'validation', 'zod')
    const none = await kivo(root, 'set', 'validation', 'none')

    expect(same.stdout).not.toContain('install:')
    expect(none.stdout).toContain('can be removed')
  })
})

import { mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { unifiedDiff } from '../packages/cli/src/diff.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const makeTempDir = useTempDirs()

async function makeProject() {
  const cwd = await makeTempDir()
  await runCli(['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git'], { cwd })
  return join(cwd, 'my-api')
}

async function snapshotDir(dir: string, prefix = ''): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
    const rel = `${prefix}${entry.name}`
    if (entry.isDirectory()) Object.assign(out, await snapshotDir(dir, `${rel}/`))
    else out[rel] = await readFile(join(dir, rel), 'utf8')
  }
  return out
}

const registry = 'src/modules.generated.ts'

async function projectWithEditedRegistry() {
  const root = await makeProject()
  await runCli(['kivo', 'g', 'module', 'users'], { cwd: root })
  await writeFile(join(root, registry), '// edited\n')
  return root
}

describe('conflict matrix', () => {
  it('never touches a hand-written file, with or without --force', async () => {
    const root = await makeProject()
    await mkdir(join(root, 'src/modules/users'), { recursive: true })
    await writeFile(join(root, 'src/modules/users/users.module.ts'), 'export const mine = 1\n')
    const before = await snapshotDir(root)

    for (const flags of [[], ['--force'], ['--force', '--yes']]) {
      const result = await runCli(['kivo', 'g', 'module', 'users', ...flags], { cwd: root })
      expect(result.code).toBe(3)
      expect(await snapshotDir(root)).toEqual(before)
    }
  })

  it('shows a diff for an edited generated file and exits 3', async () => {
    const root = await projectWithEditedRegistry()
    const before = await snapshotDir(root)

    const result = await runCli(['kivo', 'g', 'module', 'posts'], { cwd: root })

    expect(result.code).toBe(3)
    expect(result.stdout).toContain(`conflict ${registry}`)
    expect(result.stdout).toContain('-// edited')
    expect(result.stdout).toContain('+export const modules = new Hono<AppEnv>()')
    expect(await snapshotDir(root)).toEqual(before)
  })

  it('--json carries reason and diff', async () => {
    const root = await projectWithEditedRegistry()
    const result = await runCli(['kivo', 'g', 'module', 'posts', '--json'], { cwd: root })

    expect(result.code).toBe(3)
    expect(result.json).toMatchObject({
      ok: false,
      code: 3,
      changes: expect.arrayContaining([
        expect.objectContaining({
          type: 'conflict',
          path: registry,
          reason: expect.stringContaining('edited'),
          diff: expect.stringContaining('-// edited'),
        }),
      ]),
    })
  })

  it('--force with y overwrites and updates the hash', async () => {
    const root = await projectWithEditedRegistry()
    const result = await runCli(['kivo', 'g', 'module', 'posts', '--force'], {
      cwd: root,
      isTTY: true,
      stdin: Readable.from(['y\n']),
    })

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('Overwrite 1 file(s)? [y/N]')
    expect(await readFile(join(root, registry), 'utf8')).toContain('createPostsModule')
    const again = await runCli(['kivo', 'g', 'module', 'posts'], { cwd: root })
    expect(again.code).toBe(0)
    expect(again.stdout).not.toContain('conflict')
  })

  it('--force with n leaves the disk unchanged', async () => {
    const root = await projectWithEditedRegistry()
    const before = await snapshotDir(root)
    const result = await runCli(['kivo', 'g', 'module', 'posts', '--force'], {
      cwd: root,
      isTTY: true,
      stdin: Readable.from(['n\n']),
    })

    expect(result.code).toBe(3)
    expect(await snapshotDir(root)).toEqual(before)
  })

  it('--force without TTY and without --yes fails with 3', async () => {
    const root = await projectWithEditedRegistry()
    const before = await snapshotDir(root)
    const result = await runCli(['kivo', 'g', 'module', 'posts', '--force'], { cwd: root })

    expect(result.code).toBe(3)
    expect(result.stderr).toContain('--yes')
    expect(await snapshotDir(root)).toEqual(before)
  })

  it('--force --yes overwrites without prompting', async () => {
    const root = await projectWithEditedRegistry()
    const result = await runCli(['kivo', 'g', 'module', 'posts', '--force', '--yes'], {
      cwd: root,
    })

    expect(result.code).toBe(0)
    expect(result.stdout).not.toContain('[y/N]')
    expect(await readFile(join(root, registry), 'utf8')).toContain('createPostsModule')
  })

  it('--force --dry-run writes nothing', async () => {
    const root = await projectWithEditedRegistry()
    const before = await snapshotDir(root)
    const result = await runCli(['kivo', 'g', 'module', 'posts', '--force', '--yes', '--dry-run'], {
      cwd: root,
    })

    expect(result.code).toBe(3)
    expect(await snapshotDir(root)).toEqual(before)
  })
})

describe('drift', () => {
  it('exits 4 when a generated file was deleted, writing nothing', async () => {
    const root = await makeProject()
    await runCli(['kivo', 'g', 'module', 'users'], { cwd: root })
    await rm(join(root, 'src/modules/users/users.module.ts'))
    const before = await snapshotDir(root)

    const result = await runCli(['kivo', 'g', 'module', 'posts'], { cwd: root })

    expect(result.code).toBe(4)
    expect(result.stderr).toContain('git checkout')
    expect(await snapshotDir(root)).toEqual(before)
  })

  it('--json reports code 4', async () => {
    const root = await makeProject()
    await runCli(['kivo', 'g', 'module', 'users'], { cwd: root })
    await rm(join(root, 'src/modules/users/users.module.ts'))
    const result = await runCli(['kivo', 'g', 'module', 'posts', '--json'], { cwd: root })

    expect(result.json).toMatchObject({ ok: false, code: 4 })
  })
})

describe('name and path safety', () => {
  it.each(['../x', 'a/b', '/abs', '..', 'Users', 'health', 'class'])('rejects %s', async (name) => {
    const root = await makeProject()
    const before = await snapshotDir(root)
    const result = await runCli(['kivo', 'g', 'module', name], { cwd: root })

    expect(result.code).toBe(2)
    expect(await snapshotDir(root)).toEqual(before)
  })

  it('rejects a module dir symlinked outside the project', async () => {
    const root = await makeProject()
    const outside = await makeTempDir()
    await mkdir(join(root, 'src/modules'), { recursive: true })
    await symlink(outside, join(root, 'src/modules/users'))

    const result = await runCli(['kivo', 'g', 'module', 'users'], { cwd: root })

    expect(result.code).toBe(2)
    expect(await readdir(outside)).toEqual([])
  })

  it('rejects src symlinked outside the project', async () => {
    const root = await makeProject()
    const outside = await makeTempDir()
    await rm(join(root, 'src'), { recursive: true })
    await symlink(outside, join(root, 'src'))

    const result = await runCli(['kivo', 'g', 'module', 'users'], { cwd: root })

    expect(result.code).toBe(2)
    expect(await readdir(outside)).toEqual([])
  })

  it('rejects duplicate canonical names', async () => {
    const root = await makeProject()
    await runCli(['kivo', 'g', 'module', 'a1'], { cwd: root })
    expect((await runCli(['kivo', 'g', 'module', 'a-1'], { cwd: root })).code).toBe(2)
  })
})

describe('review fixes', () => {
  it('--force --yes --json keeps stdout pure JSON', async () => {
    const root = await projectWithEditedRegistry()
    const result = await runCli(['kivo', 'g', 'module', 'posts', '--force', '--yes', '--json'], {
      cwd: root,
    })

    expect(result.code).toBe(0)
    expect(() => JSON.parse(result.stdout)).not.toThrow()
  })

  it('prints each diff once when declined', async () => {
    const root = await projectWithEditedRegistry()
    const result = await runCli(['kivo', 'g', 'module', 'posts', '--force'], {
      cwd: root,
      isTTY: true,
      stdin: Readable.from(['n\n']),
    })

    expect(result.stdout.split('-// edited').length - 1).toBe(1)
  })

  it('keeps conflict changes when confirmation is impossible', async () => {
    const root = await projectWithEditedRegistry()
    const result = await runCli(['kivo', 'g', 'module', 'posts', '--force', '--json'], {
      cwd: root,
    })

    expect(result.code).toBe(3)
    expect(result.json).toMatchObject({
      changes: expect.arrayContaining([expect.objectContaining({ type: 'conflict' })]),
      errors: expect.arrayContaining([expect.stringContaining('--yes')]),
    })
  })

  it('explains that --force cannot override unmanaged files', async () => {
    const root = await projectWithEditedRegistry()
    await mkdir(join(root, 'src/modules/posts'), { recursive: true })
    await writeFile(join(root, 'src/modules/posts/posts.module.ts'), 'mine\n')
    const before = await snapshotDir(root)
    const result = await runCli(['kivo', 'g', 'module', 'posts', '--force', '--yes'], {
      cwd: root,
    })

    expect(result.code).toBe(3)
    expect(result.stderr).toContain('only applies to kivo-generated')
    expect(await snapshotDir(root)).toEqual(before)
  })

  it('hints --force --yes when --yes is used alone', async () => {
    const root = await projectWithEditedRegistry()
    const result = await runCli(['kivo', 'g', 'module', 'posts', '--yes'], { cwd: root })

    expect(result.code).toBe(3)
    expect(result.stderr).toContain('use --force --yes to overwrite edited generated files')
  })

  it('omits the diff for huge files', () => {
    const big = Array.from({ length: 2001 }, (_, i) => `l${i}`).join('\n')
    expect(unifiedDiff('a.ts', big, 'x')).toBe(
      'a.ts: 2001 lines on disk vs 1 generated, diff omitted',
    )
  })

  it('outputs hunks with 3 lines of context', () => {
    const lines = Array.from({ length: 30 }, (_, i) => `l${i}`)
    const changed = [...lines]
    changed[15] = 'CHANGED'
    const diff = unifiedDiff('a.ts', lines.join('\n'), changed.join('\n'))

    expect(diff).toContain('@@ -13,7 +13,7 @@')
    expect(diff).toContain('-l15\n+CHANGED')
    expect(diff).toContain(' l12')
    expect(diff).not.toContain('l11')
    expect(diff).not.toContain('l19')
  })

  it('rejects manifest keys with backslashes', async () => {
    const root = await makeProject()
    const manifestPath = join(root, '.kivo/manifest.json')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    manifest.files['src\\evil.ts'] = 'sha256:x'
    await writeFile(manifestPath, JSON.stringify(manifest))

    expect((await runCli(['kivo', 'g', 'module', 'users'], { cwd: root })).code).toBe(2)
  })

  it('exits 2 when a parent of a target is a file', async () => {
    const root = await makeProject()
    await mkdir(join(root, 'src/modules'), { recursive: true })
    await writeFile(join(root, 'src/modules/users'), 'file\n')

    expect((await runCli(['kivo', 'g', 'module', 'users'], { cwd: root })).code).toBe(2)
  })
})

describe('edited files whose template did not change', () => {
  const adapter = 'src/shared/adapters/console-logger.adapter.ts'
  const middleware = 'src/shared/middleware/logger.middleware.ts'
  const mine = '// mine\n'

  async function projectWithEditedAdapter() {
    const root = await makeProject()
    await runCli(['kivo', 'add', 'logger', '--provider', 'console'], { cwd: root })
    await writeFile(join(root, adapter), mine)
    return root
  }

  it('do not stop another capability from being added', async () => {
    const root = await projectWithEditedAdapter()

    const result = await runCli(['kivo', 'add', 'cors', '--provider', 'hono'], { cwd: root })

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('added cors')
    expect(await readFile(join(root, adapter), 'utf8')).toBe(mine)
  })

  it('stay edited in the manifest, so the next command keeps them too', async () => {
    const root = await projectWithEditedAdapter()
    const manifest = async () =>
      JSON.parse(await readFile(join(root, '.kivo/manifest.json'), 'utf8')).files[adapter]
    const recorded = await manifest()

    await runCli(['kivo', 'add', 'cors', '--provider', 'hono'], { cwd: root })
    const result = await runCli(['kivo', 'add', 'events', '--provider', 'memory', '--json'], {
      cwd: root,
    })

    expect(await manifest()).toBe(recorded)
    expect(result.json).toMatchObject({
      changes: expect.arrayContaining([
        { type: 'keep', path: adapter, reason: 'edited, template unchanged' },
      ]),
    })
  })

  it('still conflict when the command changes their template', async () => {
    const root = await projectWithEditedAdapter()
    await writeFile(join(root, middleware), mine)
    const before = await snapshotDir(root)

    const result = await runCli(['kivo', 'add', 'config', '--provider', 'zod'], { cwd: root })
    const traced = await runCli(['kivo', 'add', 'telemetry', '--provider', 'otel'], { cwd: root })

    expect(result.code).toBe(0)
    expect(traced.code).toBe(3)
    expect(await readFile(join(root, adapter), 'utf8')).toBe(before[adapter])
  })

  it('are up to date when the edit is the new template itself', async () => {
    const root = await makeProject()
    await runCli(['kivo', 'g', 'module', 'users'], { cwd: root })
    const twin = await makeProject()
    for (const name of ['users', 'posts']) {
      await runCli(['kivo', 'g', 'module', name], { cwd: twin })
    }
    await writeFile(join(root, registry), await readFile(join(twin, registry), 'utf8'))

    const result = await runCli(['kivo', 'g', 'module', 'posts'], { cwd: root })
    const next = await runCli(['kivo', 'g', 'module', 'comments'], { cwd: root })

    expect(result.code).toBe(0)
    expect(next.stdout).toContain(`update ${registry}`)
  })
})

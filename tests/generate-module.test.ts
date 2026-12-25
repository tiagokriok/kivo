import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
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

const readManifest = async (root: string) =>
  JSON.parse(await readFile(join(root, '.kivo/manifest.json'), 'utf8'))

describe('kivo g module', () => {
  it('creates the module, registers the route and updates the manifest', async () => {
    const root = await makeProject()
    const result = await runCli(['kivo', 'g', 'module', 'users'], { cwd: root })

    expect(result.code).toBe(0)
    expect(result.stdout.split('\n').filter(Boolean)).toEqual([
      'create src/modules/users/users.module.ts',
      'update src/modules.generated.ts',
    ])
    expect(
      await readFile(join(root, 'src/modules/users/users.module.ts'), 'utf8'),
    ).toMatchSnapshot()
    expect(await readFile(join(root, 'src/modules.generated.ts'), 'utf8')).toMatchSnapshot()
    const manifest = await readManifest(root)
    expect(manifest.modules.users).toEqual({
      entity: 'Users',
      controllers: [],
      useCases: [],
      ports: [],
      adapters: [],
    })
    expect(Object.keys(manifest.files).sort()).toEqual([
      'src/handlers.generated.ts',
      'src/index.ts',
      'src/middleware.generated.ts',
      'src/modules.generated.ts',
      'src/modules/users/users.module.ts',
    ])
    expect(manifest.files['src/modules/users/users.module.ts']).toMatch(/^sha256:[0-9a-f]{64}$/)
  })

  it('accepts the long alias and kebab names literally', async () => {
    const root = await makeProject()
    const result = await runCli(['kivo', 'generate', 'module', 'order-items'], { cwd: root })

    expect(result.code).toBe(0)
    const registry = await readFile(join(root, 'src/modules.generated.ts'), 'utf8')
    expect(registry).toContain(".route('/order-items', createOrderItemsModule())")
  })

  it('registers two modules in order', async () => {
    const root = await makeProject()
    await runCli(['kivo', 'g', 'module', 'users'], { cwd: root })
    const second = await runCli(['kivo', 'g', 'module', 'posts'], { cwd: root })

    expect(second.code).toBe(0)
    expect(second.stdout).toContain('update src/modules.generated.ts')
    expect(await readFile(join(root, 'src/modules.generated.ts'), 'utf8')).toMatchSnapshot()
  })

  it('is idempotent', async () => {
    const root = await makeProject()
    await runCli(['kivo', 'g', 'module', 'users'], { cwd: root })
    const before = await snapshotDir(root)

    const again = await runCli(['kivo', 'g', 'module', 'users'], { cwd: root })

    expect(again.code).toBe(0)
    expect(again.stdout.split('\n').filter(Boolean)).toEqual([
      'skip src/modules/users/users.module.ts',
      'skip src/modules.generated.ts',
    ])
    expect(await snapshotDir(root)).toEqual(before)
  })

  it('runs from a subdirectory', async () => {
    const root = await makeProject()
    const result = await runCli(['kivo', 'g', 'module', 'users'], { cwd: join(root, 'src') })

    expect(result.code).toBe(0)
    expect(Object.keys(await snapshotDir(root))).toContain('src/modules/users/users.module.ts')
  })

  it('--dry-run lists changes and writes nothing', async () => {
    const root = await makeProject()
    const before = await snapshotDir(root)
    const result = await runCli(['kivo', 'g', 'module', 'users', '--dry-run'], { cwd: root })

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('create src/modules/users/users.module.ts')
    expect(result.stdout).toContain('update src/modules.generated.ts')
    expect(await snapshotDir(root)).toEqual(before)
  })

  it('--json prints the envelope on success', async () => {
    const root = await makeProject()
    const result = await runCli(['kivo', 'g', 'module', 'users', '--json'], { cwd: root })

    expect(result.code).toBe(0)
    expect(result.json).toMatchObject({
      ok: true,
      code: 0,
      errors: [],
      changes: [
        { type: 'create', path: 'src/modules/users/users.module.ts' },
        { type: 'update', path: 'src/modules.generated.ts' },
      ],
    })
  })

  it('--json prints the envelope on usage error', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(['kivo', 'g', 'module', 'users', '--json'], { cwd })

    expect(result.code).toBe(2)
    expect(result.json).toMatchObject({ ok: false, code: 2, changes: [] })
    expect((result.json as { errors: string[] }).errors[0]).toContain('.kivo/manifest.json')
  })

  it('exits 2 with a hint outside a project', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(['kivo', 'g', 'module', 'users'], { cwd })

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('kivo create')
  })

  it('exits 2 on an invalid manifest', async () => {
    const root = await makeProject()
    await writeFile(join(root, '.kivo/manifest.json'), '{"version":2}')
    const result = await runCli(['kivo', 'g', 'module', 'users'], { cwd: root })

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('invalid .kivo/manifest.json')
  })

  it.each([
    ['a new top-level field', { locales: ['pt-BR'] }],
    ['a new manifest version', { version: 2 }],
  ])('refuses a manifest from a newer kivo and leaves it alone: %s', async (_case, extra) => {
    const root = await makeProject()
    const file = join(root, '.kivo/manifest.json')
    const newer = JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')), ...extra })
    await writeFile(file, newer)

    const result = await runCli(['kivo', 'g', 'module', 'users'], { cwd: root })

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('update @kivojs/cli')
    expect(await readFile(file, 'utf8')).toBe(newer)
  })

  it.each([
    'Users',
    '1users',
    '../x',
    'a/b',
    'a_b',
    '-a',
    '',
    'a-',
    'a--b',
    'health',
    'constructor',
    'prototype',
    '__proto__',
    'toString',
    'valueOf',
    'hasOwnProperty',
    'class',
    'default',
    'new',
  ])('exits 2 for invalid name %j', async (name) => {
    const root = await makeProject()
    const before = await snapshotDir(root)
    const result = await runCli(['kivo', 'g', 'module', name], { cwd: root })

    expect(result.code).toBe(2)
    expect(await snapshotDir(root)).toEqual(before)
  })

  it('exits 2 for missing name, unknown command and unknown flag', async () => {
    const root = await makeProject()

    expect((await runCli(['kivo', 'g', 'module'], { cwd: root })).code).toBe(2)
    expect((await runCli(['kivo', 'nope'], { cwd: root })).code).toBe(2)
    expect((await runCli(['kivo', 'g', 'module', 'a', '--nope'], { cwd: root })).code).toBe(2)
  })

  it('exits 3 and leaves a hand-written file untouched', async () => {
    const root = await makeProject()
    await mkdir(join(root, 'src/modules/users'), { recursive: true })
    await writeFile(join(root, 'src/modules/users/users.module.ts'), 'export const mine = 1\n')
    const before = await snapshotDir(root)

    const result = await runCli(['kivo', 'g', 'module', 'users', '--json'], { cwd: root })

    expect(result.code).toBe(3)
    expect(result.json).toMatchObject({ ok: false, code: 3 })
    expect(await snapshotDir(root)).toEqual(before)
  })

  it('exits 3 when a managed file was edited', async () => {
    const root = await makeProject()
    await runCli(['kivo', 'g', 'module', 'users'], { cwd: root })
    await writeFile(join(root, 'src/modules.generated.ts'), '// edited\n')
    const before = await snapshotDir(root)

    const result = await runCli(['kivo', 'g', 'module', 'posts'], { cwd: root })

    expect(result.code).toBe(3)
    expect(result.stdout).toContain('conflict src/modules.generated.ts')
    expect(await snapshotDir(root)).toEqual(before)
  })

  it('rejects a name whose factory collides with an existing module', async () => {
    const root = await makeProject()
    await runCli(['kivo', 'g', 'module', 'a1'], { cwd: root })
    const before = await snapshotDir(root)
    const result = await runCli(['kivo', 'g', 'module', 'a-1'], { cwd: root })

    expect(result.code).toBe(2)
    expect(await snapshotDir(root)).toEqual(before)
  })

  it('adopts an unmanaged file identical to the render', async () => {
    const root = await makeProject()
    await runCli(['kivo', 'g', 'module', 'users'], { cwd: root })
    const manifest = await readManifest(root)
    delete manifest.files['src/modules/users/users.module.ts']
    await writeFile(join(root, '.kivo/manifest.json'), JSON.stringify(manifest))
    const before = await snapshotDir(root)

    const result = await runCli(['kivo', 'g', 'module', 'users'], { cwd: root })

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('skip src/modules/users/users.module.ts')
    const after = await readManifest(root)
    expect(after.files['src/modules/users/users.module.ts']).toMatch(/^sha256:/)
    const files = await snapshotDir(root)
    delete files['.kivo/manifest.json']
    delete before['.kivo/manifest.json']
    expect(files).toEqual(before)
  })

  it('prints conflicts once on stdout', async () => {
    const root = await makeProject()
    await mkdir(join(root, 'src/modules/users'), { recursive: true })
    await writeFile(join(root, 'src/modules/users/users.module.ts'), 'x\n')
    const result = await runCli(['kivo', 'g', 'module', 'users'], { cwd: root })

    expect(result.code).toBe(3)
    expect(result.stdout).toContain('conflict src/modules/users/users.module.ts: ')
    expect(result.stderr).toBe('')
  })

  it('--help --json prints only the envelope', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(['kivo', '--help', '--json'], { cwd })

    expect(result.code).toBe(0)
    expect(result.json).toMatchObject({ ok: true, code: 0, changes: [], errors: [] })
  })

  it('--json envelope survives a parse error', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(['kivo', 'g', 'module', 'a', '--json', '--nope'], { cwd })

    expect(result.code).toBe(2)
    expect(result.json).toMatchObject({ ok: false, code: 2 })
  })

  it('--help exits 0', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(['kivo', 'g', 'module', '--help'], { cwd })

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('generate module')
  })
})

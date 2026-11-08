import { readFile, writeFile } from 'node:fs/promises'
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
  return root
}

const read = (root: string, path: string) => readFile(join(root, path), 'utf8')
const readManifest = async (root: string) => JSON.parse(await read(root, '.kivo/manifest.json'))
const g = (root: string, ...args: string[]) => runCli(['kivo', 'g', ...args], { cwd: root })
const lines = (result: { stdout: string }) => result.stdout.split('\n').filter(Boolean)

const controllerPath = 'src/modules/users/adapters/inbound/users.controller.ts'
const modulePath = 'src/modules/users/users.module.ts'

async function editModule(root: string) {
  const edited = `${await read(root, modulePath)}export const extra = 1\n`
  await writeFile(join(root, modulePath), edited)
  return edited
}

describe('kivo g controller', () => {
  it('creates the controller, rewires an intact module and records it', async () => {
    const root = await makeProject()
    const result = await g(root, 'controller', 'users')

    expect(result.code).toBe(0)
    expect(lines(result)).toContain(`create ${controllerPath}`)
    expect(lines(result)).toContain(`update ${modulePath}`)
    expect(await read(root, controllerPath)).toMatchSnapshot()
    expect(await read(root, modulePath)).toMatchSnapshot()
    expect((await readManifest(root)).modules.users.controllers).toEqual(['users'])
  })

  it('is idempotent', async () => {
    const root = await makeProject()
    await g(root, 'controller', 'users')
    const again = await g(root, 'controller', 'users')

    expect(again.code).toBe(0)
    expect(lines(again).every((line) => line.startsWith('skip '))).toBe(true)
    expect((await readManifest(root)).modules.users.controllers).toEqual(['users'])
  })

  it('leaves an edited module untouched and prints a wiring snippet', async () => {
    const root = await makeProject()
    const edited = await editModule(root)
    const before = (await readManifest(root)).files[modulePath]

    const result = await g(root, 'controller', 'users')

    expect(result.code).toBe(0)
    expect(lines(result)).toContain(`create ${controllerPath}`)
    expect(lines(result)).toContain(`skip ${modulePath}`)
    expect(result.stdout).toContain(
      "import { createUsersController } from './adapters/inbound/users.controller'",
    )
    expect(result.stdout).toContain(".route('/', createUsersController(() => ({})))")
    expect(result.stdout).not.toContain('return new Hono')
    expect(await read(root, modulePath)).toBe(edited)
    const manifest = await readManifest(root)
    expect(manifest.files[modulePath]).toBe(before)
    expect(manifest.modules.users.controllers).toEqual(['users'])
  })

  it('prints the snippet on every run while the module stays edited', async () => {
    const root = await makeProject()
    await editModule(root)
    await g(root, 'controller', 'users')

    const again = await g(root, 'controller', 'users')

    expect(again.code).toBe(0)
    expect(lines(again)).toContain(`skip ${modulePath}`)
    expect(again.stdout).toContain('createUsersController')
  })

  it('overwrites an edited module with --force --yes', async () => {
    const root = await makeProject()
    await editModule(root)

    const result = await g(root, 'controller', 'users', '--force', '--yes')

    expect(result.code).toBe(0)
    expect(lines(result)).toContain(`update ${modulePath}`)
    expect(result.stdout).not.toContain('Wire the controller')
    expect(await read(root, modulePath)).toContain('createUsersController')
    expect(await read(root, modulePath)).not.toContain('extra')
  })

  it('conflicts on an edited module with --force and no confirmation', async () => {
    const root = await makeProject()
    await editModule(root)

    const result = await g(root, 'controller', 'users', '--force')

    expect(result.code).toBe(3)
  })

  it('reports the snippet in JSON for an edited module', async () => {
    const root = await makeProject()
    await editModule(root)

    const result = await g(root, 'controller', 'users', '--json')

    expect(result.code).toBe(0)
    const json = result.json as {
      ok: boolean
      changes: { type: string; path: string; reason?: string }[]
      snippet: string
    }
    expect(json.ok).toBe(true)
    expect(json.changes).toContainEqual({
      type: 'skip',
      path: modulePath,
      reason: 'edited, wire manually',
    })
    expect(json.snippet).toContain('createUsersController')
  })

  it('does not break later commands on the untouched module', async () => {
    const root = await makeProject()
    await editModule(root)
    await g(root, 'controller', 'users')

    const next = await g(root, 'module', 'posts')

    expect(next.code).toBe(0)
    expect(next.stdout).not.toContain(modulePath)
    expect(next.stderr).toBe('')
  })

  it('exits 2 with a hint when the module is missing', async () => {
    const root = await makeProject()
    const result = await g(root, 'controller', 'posts')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('kivo g module posts')
  })

  it('rejects invalid names', async () => {
    const root = await makeProject()

    expect((await g(root, 'controller', 'Bad_Name')).code).toBe(2)
    expect((await g(root, 'controller')).code).toBe(2)
  })

  it('writes nothing with --dry-run', async () => {
    const root = await makeProject()
    const manifest = await read(root, '.kivo/manifest.json')
    const result = await g(root, 'controller', 'users', '--dry-run')

    expect(result.code).toBe(0)
    expect(lines(result)).toContain(`create ${controllerPath}`)
    await expect(read(root, controllerPath)).rejects.toThrow()
    expect(await read(root, '.kivo/manifest.json')).toBe(manifest)
  })

  it('keeps stdout pure JSON', async () => {
    const root = await makeProject()
    const result = await g(root, 'controller', 'users', '--json')

    expect(result.json).toMatchObject({ ok: true, code: 0 })
  })
})

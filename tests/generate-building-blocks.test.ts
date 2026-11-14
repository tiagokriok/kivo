import { execFile } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { installDeps } from './helpers/install-deps.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const makeTempDir = useTempDirs()
const run = promisify(execFile)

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

const portPath = 'src/modules/users/domain/ports/user-repository.port.ts'
const useCasePath = 'src/modules/users/application/use-cases/create-user.use-case.ts'
const adapterPath = 'src/modules/users/adapters/outbound/d1-user-repository.adapter.ts'

describe('kivo g port', () => {
  it('creates the port and records it', async () => {
    const root = await makeProject()
    const result = await g(root, 'port', 'users/user-repository')

    expect(result.code).toBe(0)
    expect(lines(result).filter((line) => !line.startsWith('skip '))).toEqual([
      `create ${portPath}`,
    ])
    expect(await read(root, portPath)).toMatchSnapshot()
    expect((await readManifest(root)).modules.users.ports).toEqual(['user-repository'])
  })

  it('is idempotent', async () => {
    const root = await makeProject()
    await g(root, 'port', 'users/user-repository')
    const again = await g(root, 'port', 'users/user-repository')

    expect(again.code).toBe(0)
    expect(lines(again).every((line) => line.startsWith('skip '))).toBe(true)
    expect(lines(again)).toContain(`skip ${portPath}`)
    expect((await readManifest(root)).modules.users.ports).toEqual(['user-repository'])
  })

  it('exits 2 with a hint when the module is missing', async () => {
    const root = await makeProject()
    const result = await g(root, 'port', 'posts/post-repository')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('kivo g module posts')
  })

  it('exits 2 on a bad target', async () => {
    const root = await makeProject()
    expect((await g(root, 'port', 'users')).code).toBe(2)
    expect((await g(root, 'port', 'users/Bad_Name')).code).toBe(2)
    expect((await g(root, 'port', 'users/class')).code).toBe(2)
    expect((await g(root, 'port', 'users/a/b')).code).toBe(2)
  })

  it('--dry-run writes nothing and --json prints the envelope', async () => {
    const root = await makeProject()
    const dry = await g(root, 'port', 'users/user-repository', '--dry-run', '--json')

    expect(dry.json).toMatchObject({
      ok: true,
      code: 0,
      changes: expect.arrayContaining([
        expect.objectContaining({ type: 'create', path: portPath }),
      ]),
    })
    expect((await readManifest(root)).modules.users.ports).toEqual([])
    await expect(read(root, portPath)).rejects.toThrow()
  })
})

describe('kivo g use-case', () => {
  it('creates a dependency-free use case', async () => {
    const root = await makeProject()
    const result = await g(root, 'use-case', 'users/create-user')

    expect(result.code).toBe(0)
    expect(lines(result).filter((line) => !line.startsWith('skip '))).toEqual([
      `create ${useCasePath}`,
    ])
    expect(await read(root, useCasePath)).toMatchSnapshot()
    expect((await readManifest(root)).modules.users.useCases).toEqual([
      { name: 'create-user', uses: [] },
    ])
  })

  it('wires explicit ports', async () => {
    const root = await makeProject()
    await g(root, 'port', 'users/user-repository')
    await g(root, 'port', 'users/clock')
    const result = await g(root, 'use-case', 'users/create-user', '--uses', 'user-repository,clock')

    expect(result.code).toBe(0)
    expect(await read(root, useCasePath)).toMatchSnapshot()
    expect((await readManifest(root)).modules.users.useCases).toEqual([
      { name: 'create-user', uses: ['user-repository', 'clock'] },
    ])
  })

  it('exits 2 with a hint when a port is missing and creates nothing', async () => {
    const root = await makeProject()
    const result = await g(root, 'use-case', 'users/create-user', '--uses', 'user-repository')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('kivo g port users/user-repository')
    await expect(read(root, useCasePath)).rejects.toThrow()
    expect((await readManifest(root)).modules.users.useCases).toEqual([])
  })

  it('exits 2 with a hint when the module is missing', async () => {
    const root = await makeProject()
    const result = await g(root, 'use-case', 'posts/create-post')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('kivo g module posts')
  })

  it('is idempotent', async () => {
    const root = await makeProject()
    await g(root, 'port', 'users/user-repository')
    await g(root, 'use-case', 'users/create-user', '--uses', 'user-repository')
    const again = await g(root, 'use-case', 'users/create-user', '--uses', 'user-repository')

    expect(again.code).toBe(0)
    expect(lines(again).every((line) => line.startsWith('skip '))).toBe(true)
    expect(lines(again)).toContain(`skip ${useCasePath}`)
    expect((await readManifest(root)).modules.users.useCases).toHaveLength(1)
  })

  it('rejects --port', async () => {
    const root = await makeProject()
    expect((await g(root, 'use-case', 'users/create-user', '--port', 'x')).code).toBe(2)
  })
})

describe('kivo g adapter', () => {
  it('creates a plain factory without --port', async () => {
    const root = await makeProject()
    const result = await g(root, 'adapter', 'users/d1-user-repository')

    expect(result.code).toBe(0)
    expect(await read(root, adapterPath)).toMatchSnapshot()
    expect((await readManifest(root)).modules.users.adapters).toEqual([
      { name: 'd1-user-repository', port: null },
    ])
  })

  it('creates a factory satisfying the port', async () => {
    const root = await makeProject()
    await g(root, 'port', 'users/user-repository')
    const result = await g(root, 'adapter', 'users/d1-user-repository', '--port', 'user-repository')

    expect(result.code).toBe(0)
    expect(await read(root, adapterPath)).toMatchSnapshot()
    expect((await readManifest(root)).modules.users.adapters).toEqual([
      { name: 'd1-user-repository', port: 'user-repository' },
    ])
  })

  it('exits 2 with a hint when the port is missing', async () => {
    const root = await makeProject()
    const result = await g(root, 'adapter', 'users/d1-user-repository', '--port', 'user-repository')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('kivo g port users/user-repository')
    await expect(read(root, adapterPath)).rejects.toThrow()
  })

  it('is idempotent', async () => {
    const root = await makeProject()
    await g(root, 'port', 'users/user-repository')
    await g(root, 'adapter', 'users/d1-user-repository', '--port', 'user-repository')
    const again = await g(root, 'adapter', 'users/d1-user-repository', '--port', 'user-repository')

    expect(again.code).toBe(0)
    expect(lines(again).every((line) => line.startsWith('skip '))).toBe(true)
    expect(lines(again)).toContain(`skip ${adapterPath}`)
    expect((await readManifest(root)).modules.users.adapters).toHaveLength(1)
  })

  it('rejects --uses', async () => {
    const root = await makeProject()
    expect((await g(root, 'adapter', 'users/x', '--uses', 'y')).code).toBe(2)
  })
})

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')('generated building blocks', () => {
  it('typechecks and passes biome', { timeout: 300_000 }, async () => {
    const root = await makeProject()
    await g(root, 'port', 'users/user-repository')
    await g(root, 'port', 'users/clock')
    await g(root, 'use-case', 'users/create-user', '--uses', 'user-repository,clock')
    await g(root, 'use-case', 'users/list-users')
    await g(root, 'adapter', 'users/d1-user-repository', '--port', 'user-repository')
    await g(root, 'adapter', 'users/plain')
    await g(root, 'module', 'posts')
    for (const name of ['users', 'posts']) {
      await writeFile(
        join(root, `src/modules/${name}/${name}.module.ts`),
        `import { Hono } from 'hono'
import type { AppEnv } from '../../env'

export function create${name === 'users' ? 'Users' : 'Posts'}Module() {
  return new Hono<AppEnv>().get('/', (c) => c.json({ name: '${name}' }))
}
`,
      )
    }
    await writeFile(
      join(root, 'src/app-type.check.ts'),
      `import { hc } from 'hono/client'
import type { AppType } from './app'

const client = hc<AppType>('http://localhost')

export const routes = [client.users.$get, client.posts.$get]

// @ts-expect-error
export const missing = client.nope
`,
    )

    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => key === 'VITEST_MAX_WORKERS' || !key.startsWith('VITEST'),
      ),
    )
    await installDeps(root, { env })
    await run('npm', ['run', 'typecheck'], { cwd: root, env })
    await run('npx', ['biome', 'check', '.'], { cwd: root, env })
  })
})

describe('engine scope and safety', () => {
  it('does not touch or conflict on user-edited placeholders', async () => {
    const root = await makeProject()
    await g(root, 'port', 'users/user-repository')
    const edited = 'export type UserRepository = { find(id: string): Promise<string> }\n'
    await writeFile(join(root, portPath), edited)

    const useCase = await g(root, 'use-case', 'users/create-user', '--uses', 'user-repository')
    const module = await g(root, 'module', 'posts')

    expect(useCase.code).toBe(0)
    expect(module.code).toBe(0)
    expect(await read(root, portPath)).toBe(edited)
  })

  it('plans only the new file for a building block', async () => {
    const root = await makeProject()
    const result = await g(root, 'port', 'users/user-repository')

    expect(lines(result)).toEqual([`create ${portPath}`])
  })
})

describe('collisions and conflicting reruns', () => {
  it('rejects a use case named like a port it uses', async () => {
    const root = await makeProject()
    await g(root, 'port', 'users/clock')
    const result = await g(root, 'use-case', 'users/clock', '--uses', 'clock')

    expect(result.code).toBe(2)
    await expect(
      read(root, 'src/modules/users/application/use-cases/clock.use-case.ts'),
    ).rejects.toThrow()
  })

  it('rejects a used port named like the deps type', async () => {
    const root = await makeProject()
    await g(root, 'port', 'users/create-user-deps')
    const result = await g(root, 'use-case', 'users/create-user', '--uses', 'create-user-deps')

    expect(result.code).toBe(2)
  })

  it('rejects names with the same PascalCase in one kind', async () => {
    const root = await makeProject()
    await g(root, 'port', 'users/a-1b')
    const port = await g(root, 'port', 'users/a1b')
    await g(root, 'use-case', 'users/a-1b')
    const useCase = await g(root, 'use-case', 'users/a1b')
    await g(root, 'adapter', 'users/a-1b')
    const adapter = await g(root, 'adapter', 'users/a1b')

    expect([port.code, useCase.code, adapter.code]).toEqual([2, 2, 2])
  })

  it('exits 3 when a use case is rerun with different ports', async () => {
    const root = await makeProject()
    await g(root, 'port', 'users/user-repository')
    await g(root, 'use-case', 'users/create-user')
    const result = await g(root, 'use-case', 'users/create-user', '--uses', 'user-repository')

    expect(result.code).toBe(3)
    expect(result.stderr).toContain(
      'use-case create-user already exists with different dependencies',
    )
    expect((await readManifest(root)).modules.users.useCases).toEqual([
      { name: 'create-user', uses: [] },
    ])
  })

  it('exits 3 when an adapter is rerun with a different port', async () => {
    const root = await makeProject()
    await g(root, 'port', 'users/user-repository')
    await g(root, 'adapter', 'users/d1-user-repository')
    const result = await g(root, 'adapter', 'users/d1-user-repository', '--port', 'user-repository')

    expect(result.code).toBe(3)
    expect(result.stderr).toContain(
      'adapter d1-user-repository already exists with different dependencies',
    )
  })
})

describe('validation', () => {
  it('names the kind in invalid name errors', async () => {
    const root = await makeProject()

    expect((await g(root, 'port', 'users/Bad')).stderr).toContain('invalid port name')
    expect((await g(root, 'use-case', 'users/Bad')).stderr).toContain('invalid use-case name')
    expect((await g(root, 'adapter', 'users/Bad')).stderr).toContain('invalid adapter name')
    expect((await g(root, 'adapter', 'users/ok', '--port', 'Bad')).stderr).toContain(
      'invalid port name',
    )
  })

  it('allows health as a building block name', async () => {
    const root = await makeProject()

    expect((await g(root, 'port', 'users/health')).code).toBe(0)
  })

  it('validates arguments before locating the project', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(['kivo', 'g', 'port', 'Bad/x'], { cwd })

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('invalid module name')
  })
})

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { quoteForShell } from '../packages/cli/src/exec.js'
import { detectFormatter, formatRendered } from '../packages/cli/src/format.js'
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

const g = (root: string, ...args: string[]) => runCli(['kivo', 'g', ...args], { cwd: root })
const moduleFile = 'src/modules/users/users.module.ts'
const original = (root: string) => readFile(join(root, moduleFile), 'utf8')

describe('own targets are always compared', () => {
  it('keeps an edited module file whose template did not change', async () => {
    const root = await makeProject()
    await writeFile(join(root, moduleFile), 'export const mine = 1\n')

    const result = await g(root, 'module', 'users')

    expect(result.code).toBe(0)
    expect(result.stdout).toContain(`keep ${moduleFile}`)
    expect(await original(root)).toBe('export const mine = 1\n')
  })

  it('exits 3 with a diff when the edited file has a new template', async () => {
    const root = await makeProject()
    await g(root, 'resource', 'products')
    const file = 'src/modules/products/products.module.ts'
    await writeFile(join(root, file), 'export const mine = 1\n')

    const result = await g(root, 'resource', 'products', '--crud')

    expect(result.code).toBe(3)
    expect(result.stdout).toContain(`conflict ${file}`)
    expect(result.stdout).toContain('-export const mine = 1')
  })

  it('--force --yes restores the edited module file', async () => {
    const root = await makeProject()
    const generated = await original(root)
    await writeFile(join(root, moduleFile), 'export const mine = 1\n')

    const result = await g(root, 'module', 'users', '--force', '--yes')

    expect(result.code).toBe(0)
    expect(await original(root)).toBe(generated)
  })

  it('keeps an edited port on a rerun and restores it with --force', async () => {
    const root = await makeProject()
    const portFile = join(root, 'src/modules/users/domain/ports/clock.port.ts')
    await g(root, 'port', 'users/clock')
    const generated = await readFile(portFile, 'utf8')
    await writeFile(portFile, 'export type Clock = { now(): Date }\n')

    expect((await g(root, 'port', 'users/clock')).code).toBe(0)
    expect(await readFile(portFile, 'utf8')).toBe('export type Clock = { now(): Date }\n')
    expect((await g(root, 'port', 'users/clock', '--force', '--yes')).code).toBe(0)
    expect(await readFile(portFile, 'utf8')).toBe(generated)
  })

  it('does not plan unrelated edited files', async () => {
    const root = await makeProject()
    await writeFile(join(root, moduleFile), 'export const mine = 1\n')

    const result = await g(root, 'module', 'posts')

    expect(result.code).toBe(0)
    expect(await original(root)).toBe('export const mine = 1\n')
  })
})

describe('drift and own targets', () => {
  it('regenerates a missing own target instead of reporting drift', async () => {
    const root = await makeProject()
    const generated = await original(root)
    await rm(join(root, moduleFile))

    const result = await g(root, 'module', 'users')

    expect(result.code).toBe(0)
    expect(result.stdout).toContain(`create ${moduleFile}`)
    expect(await original(root)).toBe(generated)
  })

  it('reports other missing files as drift and suggests restore or remove module', async () => {
    const root = await makeProject()
    await rm(join(root, moduleFile))

    const result = await g(root, 'module', 'posts')

    expect(result.code).toBe(4)
    expect(result.stderr).toContain('git checkout')
    expect(result.stderr).toContain('.kivo/manifest.json')
    expect(result.stderr).toContain('kivo remove module')
  })
})

describe('reserved identifiers', () => {
  it.each([
    'record',
    'partial',
    'required',
    'readonly',
    'pick',
    'omit',
    'promise',
    'array',
    'map',
    'set',
    'weak-map',
    'weak-set',
    'date',
    'error',
    'object',
    'string',
    'number',
    'boolean',
    'function',
    'symbol',
    'big-int',
    'reg-exp',
    'json',
    'math',
    'response',
    'request',
    'url',
    'headers',
    'hono',
    'app-env',
  ])('rejects %s', async (name) => {
    const root = await makeProject()

    expect((await g(root, 'port', `users/${name}`)).code).toBe(2)
    expect((await g(root, 'use-case', `users/${name}`)).code).toBe(2)
    expect((await g(root, 'adapter', `users/${name}`)).code).toBe(2)
    expect((await g(root, 'module', name)).code).toBe(2)
  })

  it('rejects g port users/record with a clear message', async () => {
    const root = await makeProject()
    const result = await g(root, 'port', 'users/record')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('reserved')
  })
})

describe('dependency comparison', () => {
  it('treats --uses as a set', async () => {
    const root = await makeProject()
    await g(root, 'port', 'users/clock')
    await g(root, 'port', 'users/user-repository')
    await g(root, 'use-case', 'users/create-user', '--uses', 'clock,user-repository')

    const again = await g(root, 'use-case', 'users/create-user', '--uses', 'user-repository,clock')

    expect(again.code).toBe(0)
  })
})

describe('apply-time recheck', () => {
  it('uses a distinct reason and no --force hint', async () => {
    const root = await makeProject()
    const target = join(root, 'src/modules/posts/posts.module.ts')
    let tampered = false

    const result = await runCli(['kivo', 'g', 'module', 'posts', '--force', '--yes'], {
      cwd: root,
      fs: {
        readFile: async (path) => {
          if (path === target && !tampered) {
            tampered = true
            await mkdir(dirname(target), { recursive: true })
            await writeFile(target, 'mine\n')
          }
          return readFile(path, 'utf8')
        },
      },
    })

    expect(result.code).toBe(3)
    expect(result.stdout).toContain('changed during apply, retry')
    expect(result.stderr).not.toContain('only applies to kivo-generated')
  })
})

describe('--force --json', () => {
  it('never prompts and requires --yes', async () => {
    const root = await makeProject()
    await writeFile(join(root, moduleFile), 'export const mine = 1\n')

    const result = await runCli(['kivo', 'g', 'module', 'users', '--force', '--json'], {
      cwd: root,
      isTTY: true,
      stdin: Readable.from(['y\n']),
    })

    expect(result.code).toBe(3)
    expect(result.stderr).not.toContain('[y/N]')
    expect(result.json).toMatchObject({
      ok: false,
      code: 3,
      errors: expect.arrayContaining(['--json requires --yes to confirm overwrites']),
      changes: expect.arrayContaining([
        expect.objectContaining({ type: 'conflict', diff: expect.stringContaining('mine') }),
      ]),
    })
    expect(await original(root)).toBe('export const mine = 1\n')
  })
})

describe('exec quoting', () => {
  it('quotes every argument and doubles internal quotes', () => {
    expect(quoteForShell('abc')).toBe('"abc"')
    expect(quoteForShell('a b')).toBe('"a b"')
    expect(quoteForShell('say "hi"')).toBe('"say ""hi"""')
    expect(quoteForShell('')).toBe('""')
  })
})

describe('formatter concurrency', () => {
  it('formats files concurrently and keeps order', async () => {
    const root = await makeTempDir()
    await mkdir(join(root, 'node_modules/.bin'), { recursive: true })
    await writeFile(join(root, 'biome.json'), '{}')
    await writeFile(join(root, 'node_modules/.bin/biome'), '')
    let inFlight = 0
    let peak = 0
    const exec = async (_cmd: string, args: string[], options: { input?: string }) => {
      inFlight += 1
      peak = Math.max(peak, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 20))
      inFlight -= 1
      return { code: 0, stdout: `${options.input}!${args.length}` }
    }
    const formatter = await detectFormatter(root)

    const result = await formatRendered(
      formatter,
      root,
      { 'a.ts': 'a', 'b.ts': 'b', 'c.ts': 'c' },
      { cwd: root, isTTY: false, stdout: { write() {} }, stderr: { write() {} }, exec },
    )

    expect(peak).toBeGreaterThan(1)
    expect(Object.keys(result)).toEqual(['a.ts', 'b.ts', 'c.ts'])
    expect(result['b.ts']).toBe('b!2')
  })
})

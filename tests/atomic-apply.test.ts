import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { main as kivoMain } from '../packages/cli/src/main.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const makeTempDir = useTempDirs()
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..')

async function makeProject() {
  const cwd = await makeTempDir()
  await runCli(['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git'], { cwd })
  return join(cwd, 'my-api')
}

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

async function installFakeBiome(root: string) {
  await mkdir(join(root, 'node_modules/.bin'), { recursive: true })
  await writeFile(join(root, 'node_modules/.bin/biome'), '')
}

function fakeFormatExec(_cmd: string, args: string[], _cwd: string, input?: string) {
  if (!args.some((arg) => arg.startsWith('--stdin-file'))) return undefined
  const text = input ?? ''
  return { code: 0, stdout: text.endsWith('// formatted\n') ? text : `${text}// formatted\n` }
}

describe('atomic apply', () => {
  it('rolls back everything when a write fails mid-apply', async () => {
    const root = await makeProject()
    await runCli(['kivo', 'g', 'module', 'users'], { cwd: root })
    const before = await snapshotDir(root)
    let writes = 0

    const result = await runCli(['kivo', 'g', 'module', 'posts'], {
      cwd: root,
      fs: {
        writeFile: async (path, contents) => {
          writes += 1
          if (writes === 2) throw new Error('disk full')
          await writeFile(path, contents)
        },
      },
    })

    expect(result.code).toBe(1)
    expect(result.stderr).toContain('disk full')
    expect(await snapshotDir(root)).toEqual(before)
  })

  it('removes directories created before a failure', async () => {
    const root = await makeProject()
    const before = await snapshotDir(root)

    const result = await runCli(['kivo', 'g', 'module', 'users'], {
      cwd: root,
      fs: {
        rename: async () => {
          throw new Error('rename failed')
        },
      },
    })

    expect(result.code).toBe(1)
    expect(await snapshotDir(root)).toEqual(before)
  })

  it('exits 3 and does not clobber a file edited between plan and apply', async () => {
    const root = await makeProject()
    await runCli(['kivo', 'g', 'module', 'users'], { cwd: root })
    const registry = join(root, 'src/modules.generated.ts')
    let tampered = false

    const result = await runCli(['kivo', 'g', 'module', 'posts'], {
      cwd: root,
      fs: {
        readFile: async (path) => {
          if (path === registry && !tampered) {
            tampered = true
            await writeFile(registry, '// edited concurrently\n')
          }
          return readFile(path, 'utf8')
        },
      },
    })

    expect(result.code).toBe(3)
    expect(result.stdout).toContain('conflict src/modules.generated.ts')
    expect(result.stdout).toContain('skip src/modules/posts/posts.module.ts')
    expect(await readFile(registry, 'utf8')).toBe('// edited concurrently\n')
    expect(existsSync(join(root, 'src/modules/posts'))).toBe(false)
  })

  it('exits 3 when a created file appears between plan and apply', async () => {
    const root = await makeProject()
    const target = join(root, 'src/modules/users/users.module.ts')
    let tampered = false

    const result = await runCli(['kivo', 'g', 'module', 'users'], {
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
    expect(await readFile(target, 'utf8')).toBe('mine\n')
  })
})

describe('formatter integration', () => {
  it('does not call a formatter when none is detected', async () => {
    const root = await makeProject()
    const result = await runCli(['kivo', 'g', 'module', 'users'], { cwd: root })

    expect(result.code).toBe(0)
    expect(result.calls).toEqual([])
  })

  it('formats touched files and a rerun yields only skips', async () => {
    const root = await makeProject()
    await installFakeBiome(root)

    const first = await runCli(['kivo', 'g', 'module', 'users'], {
      cwd: root,
      exec: fakeFormatExec,
    })
    expect(first.code).toBe(0)
    expect(await readFile(join(root, 'src/modules/users/users.module.ts'), 'utf8')).toMatch(
      /\/\/ formatted\n$/,
    )
    const manifest = JSON.parse(await readFile(join(root, '.kivo/manifest.json'), 'utf8'))
    expect(manifest.files['src/modules/users/users.module.ts']).toMatch(/^sha256:/)
    const before = await snapshotDir(root)

    const again = await runCli(['kivo', 'g', 'module', 'users'], {
      cwd: root,
      exec: fakeFormatExec,
    })

    expect(again.code).toBe(0)
    expect(again.stdout.split('\n').filter(Boolean)).toEqual([
      'skip src/modules/users/users.module.ts',
      'skip src/modules.generated.ts',
    ])
    expect(await snapshotDir(root)).toEqual(before)
  })

  it('rolls back when the formatter fails', async () => {
    const root = await makeProject()
    await installFakeBiome(root)
    const before = await snapshotDir(root)
    let calls = 0

    const result = await runCli(['kivo', 'g', 'module', 'users'], {
      cwd: root,
      exec: (cmd, args, cwd, input) => {
        calls += 1
        if (calls === 1) return fakeFormatExec(cmd, args, cwd, input)
        return { code: 2, stdout: '' }
      },
    })

    expect(result.code).toBe(1)
    expect(await snapshotDir(root)).toEqual(before)
  })

  it('stays idempotent with the real biome', async () => {
    const root = await makeProject()
    await mkdir(join(root, 'node_modules/.bin'), { recursive: true })
    await symlink(join(repoRoot, 'node_modules/.bin/biome'), join(root, 'node_modules/.bin/biome'))
    const exec = (cmd: string, args: string[], cwd: string, input?: string) => {
      const run = spawnSync(cmd, args, { cwd, encoding: 'utf8', input })
      return { code: run.status ?? 1, stdout: run.stdout }
    }

    const first = await runCli(['kivo', 'g', 'module', 'order-items'], { cwd: root, exec })
    expect(first.code).toBe(0)
    const before = await snapshotDir(root)
    const again = await runCli(['kivo', 'g', 'module', 'order-items'], { cwd: root, exec })

    expect(again.stdout.split('\n').filter(Boolean)).toEqual([
      'skip src/modules/order-items/order-items.module.ts',
      'skip src/modules.generated.ts',
    ])
    expect(await snapshotDir(root)).toEqual(before)
  })
})

describe('formatter detection', () => {
  it('detects prettier from a ts config and formats via stdin in the project root', async () => {
    const root = await makeProject()
    await writeFile(join(root, '.prettierrc.ts'), 'export default {}\n')
    await mkdir(join(root, 'node_modules/.bin'), { recursive: true })
    await writeFile(join(root, 'node_modules/.bin/prettier'), '')

    const result = await runCli(['kivo', 'g', 'module', 'users'], {
      cwd: root,
      exec: (_cmd, _args, _cwd, input) => ({ code: 0, stdout: `${input}\n` }),
    })

    expect(result.code).toBe(0)
    expect(result.calls[0]).toMatchObject({
      args: ['--stdin-filepath', join(root, 'src/modules/users/users.module.ts')],
      cwd: root,
    })
  })
})

describe('--verify', () => {
  const typecheckExits = (code: number) => (_cmd: string, args: string[]) =>
    args.includes('typecheck') ? { code, stdout: 'TS2322' } : undefined

  it('exits 5 and keeps written files when typecheck fails', async () => {
    const root = await makeProject()
    const result = await runCli(['kivo', 'g', 'module', 'users', '--verify'], {
      cwd: root,
      exec: typecheckExits(2),
    })

    expect(result.code).toBe(5)
    expect(result.stderr).toContain('TS2322')
    expect(existsSync(join(root, 'src/modules/users/users.module.ts'))).toBe(true)
    expect(result.calls.at(-1)).toMatchObject({ cmd: 'npm', args: ['run', 'typecheck'] })
  })

  it('exits 0 when typecheck passes and uses the lockfile package manager', async () => {
    const root = await makeProject()
    await writeFile(join(root, 'pnpm-lock.yaml'), '')
    const result = await runCli(['kivo', 'g', 'module', 'users', '--verify'], {
      cwd: root,
      exec: typecheckExits(0),
    })

    expect(result.code).toBe(0)
    expect(result.calls.at(-1)).toMatchObject({ cmd: 'pnpm', args: ['run', 'typecheck'] })
  })

  it('prefers the packageManager field over lockfiles', async () => {
    const root = await makeProject()
    await writeFile(join(root, 'pnpm-lock.yaml'), '')
    await writeFile(join(root, 'package.json'), JSON.stringify({ packageManager: 'yarn@4.0.0' }))
    const result = await runCli(['kivo', 'g', 'module', 'users', '--verify'], {
      cwd: root,
      exec: typecheckExits(0),
    })

    expect(result.calls.at(-1)).toMatchObject({ cmd: 'yarn' })
  })

  it('exits 5 when no exec is available', async () => {
    const root = await makeProject()
    const stderr: string[] = []
    const code = await kivoMain(['g', 'module', 'users', '--verify'], {
      cwd: root,
      isTTY: false,
      stdout: { write: () => true },
      stderr: { write: (chunk) => stderr.push(chunk) },
    })

    expect(code).toBe(5)
    expect(stderr.join('')).toContain('no exec')
  })

  it('does not verify on --dry-run or without the flag', async () => {
    const root = await makeProject()
    const dry = await runCli(['kivo', 'g', 'module', 'users', '--verify', '--dry-run'], {
      cwd: root,
      exec: typecheckExits(2),
    })
    const plain = await runCli(['kivo', 'g', 'module', 'users'], {
      cwd: root,
      exec: typecheckExits(2),
    })

    expect(dry.code).toBe(0)
    expect(plain.code).toBe(0)
    expect(dry.calls).toEqual([])
  })
})

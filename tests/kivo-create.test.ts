import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const makeTempDir = useTempDirs()

async function readTree(dir: string, prefix = ''): Promise<Record<string, string>> {
  const entries = await readdir(join(dir, prefix), { withFileTypes: true })
  const trees = await Promise.all(
    entries.map(async (entry) =>
      entry.isDirectory()
        ? readTree(dir, `${prefix}${entry.name}/`)
        : { [`${prefix}${entry.name}`]: await readFile(join(dir, prefix, entry.name), 'utf8') },
    ),
  )
  return Object.assign({}, ...trees)
}

const flagSets = [
  ['--yes', '--skip-install', '--skip-git'],
  ['--yes', '--skip-git', '--package-manager', 'pnpm', '--validation', 'none'],
  ['--yes'],
]

describe('kivo create', () => {
  it.each(flagSets)('matches create-kivo for %s', async (...flags) => {
    const [a, b] = [await makeTempDir(), await makeTempDir()]
    const viaBin = await runCli(['create-kivo', 'my-api', ...flags], { cwd: a })
    const viaKivo = await runCli(['kivo', 'create', 'my-api', ...flags], { cwd: b })

    expect(viaKivo.code).toBe(0)
    expect(viaKivo.code).toBe(viaBin.code)
    expect(viaKivo.stdout).toBe(viaBin.stdout)
    expect(viaKivo.stderr).toBe(viaBin.stderr)
    expect(viaKivo.calls.map(({ cmd, args }) => ({ cmd, args }))).toEqual(
      viaBin.calls.map(({ cmd, args }) => ({ cmd, args })),
    )
    expect(await readTree(join(b, 'my-api'))).toEqual(await readTree(join(a, 'my-api')))
  })

  it('prompts like create-kivo', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(['kivo', 'create', 'my-api', '--skip-install', '--skip-git'], {
      cwd,
      isTTY: true,
      stdin: Readable.from(['yarn\n', 'none\n']),
    })

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('Package manager')
    const pkg = JSON.parse(await readFile(join(cwd, 'my-api/package.json'), 'utf8'))
    expect(pkg.dependencies.zod).toBeUndefined()
  })

  it('exits 2 on an unknown flag and writes nothing', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(['kivo', 'create', 'my-api', '--nope'], { cwd })

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('kivo create <name>')
    expect(await readdir(cwd)).toEqual([])
  })

  it('exits 2 when the name is missing', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(['kivo', 'create', '--yes'], { cwd })

    expect(result.code).toBe(2)
    expect(await readdir(cwd)).toEqual([])
  })

  it('exits 2 when the target is non-empty', async () => {
    const cwd = await makeTempDir()
    await mkdir(join(cwd, 'my-api'))
    await writeFile(join(cwd, 'my-api/keep.txt'), 'x')
    const result = await runCli(['kivo', 'create', 'my-api', '--yes'], { cwd })

    expect(result.code).toBe(2)
  })

  it('prints create usage with --help', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(['kivo', 'create', '--help'], { cwd })

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('kivo create <name>')
  })

  it('is listed in kivo --help', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(['kivo', '--help'], { cwd })

    expect(result.stdout).toContain('create <name>')
  })
})

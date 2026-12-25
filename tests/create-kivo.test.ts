import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { hashContents } from '@kivojs/cli'
import { describe, expect, it } from 'vitest'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const makeTempDir = useTempDirs()
const initArgs = ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git']

async function listFiles(dir: string, prefix = ''): Promise<string[]> {
  const entries = await readdir(join(dir, prefix), { withFileTypes: true })
  const nested = await Promise.all(
    entries.map((entry) =>
      entry.isDirectory()
        ? listFiles(dir, `${prefix}${entry.name}/`)
        : Promise.resolve([`${prefix}${entry.name}`]),
    ),
  )
  return nested.flat().sort()
}

describe('create-kivo with defaults', () => {
  it('scaffolds the expected file tree', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(initArgs, { cwd })

    expect(result.code).toBe(0)
    expect(await listFiles(join(cwd, 'my-api'))).toMatchSnapshot()
  })

  it('renders the key files', async () => {
    const cwd = await makeTempDir()
    await runCli(initArgs, { cwd })
    const keyFiles = [
      'package.json',
      'wrangler.jsonc',
      'tsconfig.json',
      'src/env.ts',
      'src/index.ts',
      'src/app.ts',
      'src/modules.generated.ts',
      'src/app.test.ts',
      'worker-configuration.d.ts',
    ]

    for (const file of keyFiles) {
      expect(await readFile(join(cwd, 'my-api', file), 'utf8')).toMatchSnapshot(file)
    }
  })

  it('writes the initial manifest', async () => {
    const cwd = await makeTempDir()
    await runCli(initArgs, { cwd })
    const manifest = JSON.parse(await readFile(join(cwd, 'my-api/.kivo/manifest.json'), 'utf8'))

    expect(manifest).toEqual({
      version: 1,
      kivo: expect.any(String),
      starter: expect.any(Object),
      runtime: 'cloudflare-workers',
      validation: 'zod',
      modules: {},
      capabilities: {},
      files: {
        'src/handlers.generated.ts': hashContents(
          await readFile(join(cwd, 'my-api/src/handlers.generated.ts'), 'utf8'),
        ),
        'src/index.ts': hashContents(await readFile(join(cwd, 'my-api/src/index.ts'), 'utf8')),
        'src/middleware.generated.ts': hashContents(
          await readFile(join(cwd, 'my-api/src/middleware.generated.ts'), 'utf8'),
        ),
        'src/modules.generated.ts': hashContents(
          await readFile(join(cwd, 'my-api/src/modules.generated.ts'), 'utf8'),
        ),
      },
      jobs: [],
      schedules: [],
      listeners: [],
      httpClients: [],
      websockets: [],
      mcpTools: [],
    })
  })

  it('has no kivo dependency or import in the generated app', async () => {
    const cwd = await makeTempDir()
    await runCli(initArgs, { cwd })
    const root = join(cwd, 'my-api')
    const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
    const depNames = [
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.devDependencies ?? {}),
    ]

    expect(depNames.filter((name) => name.includes('kivo'))).toEqual([])
    for (const file of await listFiles(root)) {
      if (!file.startsWith('src/')) continue
      expect(await readFile(join(root, file), 'utf8')).not.toMatch(/from ['"][^'"]*kivo/)
    }
  })
})

describe('--version', () => {
  it.each([
    ['kivo', '--version'],
    ['kivo', '-v'],
    ['create-kivo', '--version'],
  ])('%s %s prints the package version', async (bin, flag) => {
    const { version } = JSON.parse(
      await readFile(join(import.meta.dirname, '../packages/cli/package.json'), 'utf8'),
    )

    const result = await runCli([bin, flag], { cwd: await makeTempDir() })

    expect(result).toMatchObject({ code: 0, stdout: `${version}\n`, stderr: '' })
  })
})

describe('create-kivo usage errors', () => {
  it('exits 2 and writes nothing when the target is non-empty', async () => {
    const cwd = await makeTempDir()
    const target = join(cwd, 'my-api')
    await mkdir(target)
    await writeFile(join(target, 'keep.txt'), 'x')

    const result = await runCli(initArgs, { cwd })

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('my-api')
    expect(await listFiles(target)).toEqual(['keep.txt'])
  })

  it('exits 2 when the name is missing', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(['create-kivo', '--yes'], { cwd })

    expect(result.code).toBe(2)
    expect(result.stderr).not.toBe('')
    expect(await readdir(cwd)).toEqual([])
  })

  it.each(['../x', 'a/b', 'My-Api', '.x', 'my_api', 'my.api', 'x-', 'a'.repeat(64)])(
    'exits 2 and writes nothing for invalid name %s',
    async (name) => {
      const cwd = await makeTempDir()
      const result = await runCli(['create-kivo', name, '--yes'], { cwd })

      expect(result.code).toBe(2)
      expect(await readdir(cwd)).toEqual([])
    },
  )

  it('accepts a 63-char name and a single char name', async () => {
    const cwd = await makeTempDir()

    expect((await runCli(['create-kivo', 'a'.repeat(63), '--yes'], { cwd })).code).toBe(0)
    expect((await runCli(['create-kivo', 'a', '--yes'], { cwd })).code).toBe(0)
  })

  it('exits 2 on an unknown flag', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(['create-kivo', 'my-api', '--nope'], { cwd })

    expect(result.code).toBe(2)
    expect(await readdir(cwd)).toEqual([])
  })
})

describe('kivo', () => {
  it('prints usage with --help', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(['kivo', '--help'], { cwd })

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('kivo')
  })
})

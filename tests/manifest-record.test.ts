import { readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { hashContents } from '@kivojs/cli'
import { describe, expect, it } from 'vitest'
import { cliVersion, isNewer } from '../packages/cli/src/version.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const makeTempDir = useTempDirs()

async function makeProject(...flags: string[]) {
  const cwd = await makeTempDir()
  await runCli(['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', ...flags], {
    cwd,
  })
  return join(cwd, 'my-api')
}

const kivo = (root: string, ...args: string[]) => runCli(['kivo', ...args], { cwd: root })
const manifestPath = (root: string) => join(root, '.kivo/manifest.json')
const manifestOf = async (root: string) => JSON.parse(await readFile(manifestPath(root), 'utf8'))

async function editManifest(root: string, change: (manifest: Record<string, unknown>) => void) {
  const manifest = await manifestOf(root)
  change(manifest)
  await writeFile(manifestPath(root), `${JSON.stringify(manifest, null, 2)}\n`)
}

async function readTree(root: string): Promise<Record<string, string>> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  const paths = entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1))
  return Object.fromEntries(
    await Promise.all(
      paths.map(async (path) => [path, await readFile(join(root, path), 'utf8')] as const),
    ),
  )
}

describe('what create records', () => {
  it.each([
    ['workers', []],
    ['workers with pnpm', ['--package-manager', 'pnpm']],
    ['node', ['--runtime', 'node']],
    ['no validation', ['--validation', 'none']],
  ])('has the hash of every written file, once: %s', async (_case, flags) => {
    const root = await makeProject(...flags)
    const { files, starter } = await manifestOf(root)
    const {
      '.kivo/manifest.json': _manifest,
      'worker-configuration.d.ts': _typegen,
      ...written
    } = await readTree(root)

    expect(Object.keys(files).filter((path) => path in starter)).toEqual([])
    expect({ ...files, ...starter }).toEqual(
      Object.fromEntries(
        Object.entries(written).map(([path, contents]) => [path, hashContents(contents)]),
      ),
    )
  })

  it('has the version of the CLI', async () => {
    const root = await makeProject()

    expect((await manifestOf(root)).kivo).toBe(await cliVersion())
  })
})

describe('starter files', () => {
  it('never block a command when edited or deleted', async () => {
    const root = await makeProject()
    await writeFile(join(root, 'tsconfig.json'), '{}\n')
    await rm(join(root, 'biome.json'))
    await rm(join(root, 'src/app.test.ts'))

    const result = await kivo(root, 'g', 'module', 'users')

    expect(result.code).toBe(0)
    expect(await readFile(join(root, 'tsconfig.json'), 'utf8')).toBe('{}\n')
  })

  it.each([
    ['generate', ['g', 'module', 'users']],
    ['add', ['add', 'config', '--provider', 'zod']],
    ['set validation', ['set', 'validation', 'none']],
    ['set runtime', ['set', 'runtime', 'node']],
  ])('keep the record from create after %s', async (_case, args) => {
    const root = await makeProject()
    const { starter } = await manifestOf(root)

    expect((await kivo(root, ...args)).code).toBe(0)
    expect((await manifestOf(root)).starter).toEqual(starter)
  })
})

describe('the recorded version', () => {
  it.each([
    ['absent', undefined],
    ['older', '0.0.1'],
  ])('is brought to this CLI by any command that writes when %s', async (_case, version) => {
    const root = await makeProject()
    for (const args of [
      ['g', 'module', 'users'],
      ['set', 'validation', 'none'],
    ]) {
      await editManifest(root, (manifest) => {
        manifest.kivo = version
      })

      expect((await kivo(root, ...args)).code).toBe(0)
      expect((await manifestOf(root)).kivo).toBe(await cliVersion())
    }
  })

  it('works without the starter record of an older project', async () => {
    const root = await makeProject()
    await editManifest(root, (manifest) => {
      delete manifest.starter
    })

    expect((await kivo(root, 'g', 'module', 'users')).code).toBe(0)
    expect(await manifestOf(root)).not.toHaveProperty('starter')
  })

  it.each([
    ['g', 'module', 'users'],
    ['add', 'logger', '--provider', 'console'],
    ['set', 'validation', 'none'],
    ['set', 'runtime', 'node'],
  ])('refuses a project a newer CLI wrote to, and leaves it alone: %s %s', async (...args) => {
    const root = await makeProject()
    await editManifest(root, (manifest) => {
      manifest.kivo = '99.0.0'
    })
    const before = await readTree(root)

    const result = await kivo(root, ...args)

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('last written by kivo 99.0.0')
    expect(result.stderr).toContain('Update @kivojs/cli to 99.0.0 or later')
    expect(await readTree(root)).toEqual(before)
  })

  it.each([
    ['0.6.1', '0.6.0', true],
    ['0.10.0', '0.9.9', true],
    ['1.0.0', '0.99.99', true],
    ['0.6.0', '0.6.0', false],
    ['0.6.0', '0.6.1', false],
    ['0.9.0', '0.10.0', false],
  ])('compares %s with %s as numbers', (version, than, expected) => {
    expect(isNewer(version, than)).toBe(expected)
  })
})

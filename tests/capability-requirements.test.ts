import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { CapabilityRegistry, Provider } from '../packages/cli/src/capabilities.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const makeTempDir = useTempDirs()

async function makeProject(extra: string[] = []) {
  const cwd = await makeTempDir()
  await runCli(['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', ...extra], {
    cwd,
  })
  return join(cwd, 'my-api')
}

const base: Provider = {
  runtimes: ['cloudflare-workers', 'node'],
  dependencies: [],
  files: () => ({ 'src/gen.ts': 'export {}\n' }),
}

const registry = (
  requires: Provider['requires'],
  db: CapabilityRegistry[string] = { providers: { sqlite: base } },
): CapabilityRegistry => ({
  db,
  repo: { providers: { main: { ...base, requires } } },
})

const kivo = (root: string, capabilities: CapabilityRegistry, ...args: string[]) =>
  runCli(['kivo', ...args], { cwd: root, capabilities })
const manifestOf = async (root: string) =>
  JSON.parse(await readFile(join(root, '.kivo/manifest.json'), 'utf8'))

describe('capability requirements', () => {
  it('missing capability exits 2 with the add hint including the sole provider', async () => {
    const root = await makeProject()

    const result = await kivo(
      root,
      registry({ capabilities: ['db'] }),
      'add',
      'repo',
      '--provider',
      'main',
    )

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('repo requires db. Run: kivo add db --provider sqlite')
    expect((await manifestOf(root)).capabilities).toEqual({})
  })

  it('omits --provider when several providers fit the runtime', async () => {
    const root = await makeProject()
    const db = { providers: { sqlite: base, pg: base, nodeOnly: { ...base, runtimes: [] } } }

    const result = await kivo(
      root,
      registry({ capabilities: ['db'] }, db),
      'add',
      'repo',
      '--provider',
      'main',
    )

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('repo requires db. Run: kivo add db')
    expect(result.stderr).not.toContain('--provider sqlite')
  })

  it('--json reports the error', async () => {
    const root = await makeProject()

    const result = await kivo(
      root,
      registry({ capabilities: ['db'] }),
      'add',
      'repo',
      '--provider',
      'main',
      '--json',
    )

    expect(result.code).toBe(2)
    expect(result.json).toMatchObject({
      ok: false,
      code: 2,
      errors: [expect.stringContaining('Run: kivo add db --provider sqlite')],
    })
  })

  it('passes once the required capability is installed', async () => {
    const root = await makeProject()
    const reg = registry({ capabilities: ['db'] })
    await kivo(root, reg, 'add', 'db', '--provider', 'sqlite')

    const result = await kivo(root, reg, 'add', 'repo', '--provider', 'main')

    expect(result.code).toBe(0)
    expect((await manifestOf(root)).capabilities).toEqual({
      db: { provider: 'sqlite' },
      repo: { provider: 'main' },
    })
  })

  it('validation mismatch exits 2 with the set validation hint', async () => {
    const root = await makeProject(['--validation', 'none'])

    const result = await kivo(
      root,
      registry({ validation: 'zod' }),
      'add',
      'repo',
      '--provider',
      'main',
    )

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('repo requires validation zod. Run: kivo set validation zod')
  })

  it('checks capabilities before validation', async () => {
    const root = await makeProject(['--validation', 'none'])

    const result = await kivo(
      root,
      registry({ capabilities: ['db'], validation: 'zod' }),
      'add',
      'repo',
      '--provider',
      'main',
    )

    expect(result.stderr).toContain('repo requires db')
  })
})

describe('set validation none with a zod-requiring provider installed', () => {
  it('exits 2 and leaves the manifest untouched', async () => {
    const root = await makeProject()
    const reg = registry({ validation: 'zod' })
    await kivo(root, reg, 'add', 'repo', '--provider', 'main')

    const result = await kivo(root, reg, 'set', 'validation', 'none')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('repo requires validation zod')
    expect((await manifestOf(root)).validation).toBe('zod')
  })

  it('--json reports the error', async () => {
    const root = await makeProject()
    const reg = registry({ validation: 'zod' })
    await kivo(root, reg, 'add', 'repo', '--provider', 'main')

    const result = await kivo(root, reg, 'set', 'validation', 'none', '--json')

    expect(result.json).toMatchObject({ ok: false, code: 2 })
  })

  it('real config blocks set validation none', async () => {
    const root = await makeProject()
    await runCli(['kivo', 'add', 'config', '--provider', 'zod'], { cwd: root })

    const result = await runCli(['kivo', 'set', 'validation', 'none'], { cwd: root })

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('config requires validation zod')
  })

  it('allows none when nothing requires zod', async () => {
    const root = await makeProject()
    const reg = registry(undefined)
    await kivo(root, reg, 'add', 'repo', '--provider', 'main')

    expect((await kivo(root, reg, 'set', 'validation', 'none')).code).toBe(0)
  })
})

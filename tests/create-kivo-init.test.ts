import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const makeTempDir = useTempDirs()
const gitConfigured = (cmd: string, args: string[]) =>
  cmd === 'git' && args[0] === 'config' ? { code: 0, stdout: 'value\n' } : undefined
const readJson = async (path: string) => JSON.parse(await readFile(path, 'utf8'))
const quiet = ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git']

describe('package manager', () => {
  it('defaults to npm with no user agent', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(['create-kivo', 'my-api', '--yes', '--skip-git'], { cwd })

    expect(result.calls).toEqual([{ cmd: 'npm', args: ['install'], cwd: join(cwd, 'my-api') }])
  })

  it.each(['pnpm', 'yarn', 'bun'])('detects %s from the user agent', async (pm) => {
    const cwd = await makeTempDir()
    const result = await runCli(['create-kivo', 'my-api', '--yes', '--skip-git'], {
      cwd,
      env: { npm_config_user_agent: `${pm}/1.2.3 npm/? node/v22.0.0 linux x64` },
    })

    expect(result.calls.map((call) => call.cmd)).toEqual([pm])
  })

  it.each([
    ['cloudflare-workers', 'packages:\n  - .\nallowBuilds:\n  esbuild: true\n  workerd: true\n'],
    ['node', 'packages:\n  - .\nallowBuilds:\n  esbuild: true\n'],
  ])('approves the starter build scripts for pnpm on %s', async (runtime, expected) => {
    const cwd = await makeTempDir()
    await runCli([...quiet, '--package-manager', 'pnpm', '--runtime', runtime], { cwd })

    expect(await readFile(join(cwd, 'my-api/pnpm-workspace.yaml'), 'utf8')).toBe(expected)
  })

  it('writes no pnpm file for other package managers', async () => {
    const cwd = await makeTempDir()
    await runCli([...quiet, '--package-manager', 'npm'], { cwd })

    await expect(readFile(join(cwd, 'my-api/pnpm-workspace.yaml'))).rejects.toThrow('ENOENT')
  })

  it('falls back to npm for an unknown user agent', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(['create-kivo', 'my-api', '--yes', '--skip-git'], {
      cwd,
      env: { npm_config_user_agent: 'deno/2.0.0' },
    })

    expect(result.calls.map((call) => call.cmd)).toEqual(['npm'])
  })

  it('flag overrides the user agent', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(
      ['create-kivo', 'my-api', '--yes', '--skip-git', '--package-manager', 'yarn'],
      { cwd, env: { npm_config_user_agent: 'pnpm/9.0.0' } },
    )

    expect(result.calls.map((call) => call.cmd)).toEqual(['yarn'])
  })

  it('exits 2 on an invalid value and writes nothing', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(['create-kivo', 'my-api', '--package-manager', 'deno'], { cwd })

    expect(result.code).toBe(2)
    expect(result.calls).toEqual([])
    await expect(readFile(join(cwd, 'my-api/package.json'))).rejects.toThrow()
  })
})

describe('validation', () => {
  it('none omits zod deps and is stored in the manifest', async () => {
    const cwd = await makeTempDir()
    const result = await runCli([...quiet, '--validation', 'none'], { cwd })
    const pkg = await readJson(join(cwd, 'my-api/package.json'))
    const manifest = await readJson(join(cwd, 'my-api/.kivo/manifest.json'))

    expect(result.code).toBe(0)
    expect(pkg.dependencies).toEqual({ hono: expect.any(String) })
    expect(manifest.validation).toBe('none')
  })

  it('zod is the default', async () => {
    const cwd = await makeTempDir()
    await runCli(quiet, { cwd })
    const pkg = await readJson(join(cwd, 'my-api/package.json'))

    expect(Object.keys(pkg.dependencies)).toEqual(['hono', '@hono/zod-validator', 'zod'])
  })

  it('exits 2 on an invalid value', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(['create-kivo', 'my-api', '--validation', 'yup'], { cwd })

    expect(result.code).toBe(2)
  })
})

describe('install', () => {
  it('--skip-install does not install', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(quiet, { cwd })

    expect(result.calls).toEqual([])
    expect(result.stderr).not.toContain('not implemented')
  })

  it('warns and still succeeds when install fails', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(['create-kivo', 'my-api', '--yes', '--skip-git'], {
      cwd,
      exec: () => ({ code: 1, stdout: '' }),
    })

    expect(result.code).toBe(0)
    expect(result.stderr).toContain('install failed')
  })
})

describe('git', () => {
  it('inits and commits when user is configured, after install', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(['create-kivo', 'my-api', '--yes'], { cwd, exec: gitConfigured })
    const dir = join(cwd, 'my-api')

    expect(result.calls).toEqual([
      { cmd: 'npm', args: ['install'], cwd: dir },
      { cmd: 'git', args: ['rev-parse', '--is-inside-work-tree'], cwd: dir },
      { cmd: 'git', args: ['init'], cwd: dir },
      { cmd: 'git', args: ['config', 'user.name'], cwd: dir },
      { cmd: 'git', args: ['config', 'user.email'], cwd: dir },
      { cmd: 'git', args: ['add', '-A'], cwd: dir },
      {
        cmd: 'git',
        args: ['commit', '-m', 'chore: initial commit from create-kivo'],
        cwd: dir,
      },
    ])
    expect(result.stderr).toBe('')
  })

  it('warns and does not commit when user is not configured', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(['create-kivo', 'my-api', '--yes', '--skip-install'], {
      cwd,
      exec: (_cmd, args) => (args[0] === 'config' ? { code: 1, stdout: '' } : undefined),
    })

    expect(result.code).toBe(0)
    expect(result.calls.map((call) => call.args[0])).toEqual([
      'rev-parse',
      'init',
      'config',
      'config',
    ])
    expect(result.stderr).toContain('git user')
  })

  it('skips init and commit inside an existing repository', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(['create-kivo', 'my-api', '--yes', '--skip-install'], {
      cwd,
      exec: (_cmd, args) => (args[0] === 'rev-parse' ? { code: 0, stdout: 'true\n' } : undefined),
    })

    expect(result.code).toBe(0)
    expect(result.calls.map((call) => call.args[0])).toEqual(['rev-parse'])
    expect(result.stdout).toContain('existing git repository')
  })

  it('--skip-git runs no git', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(quiet, { cwd })

    expect(result.calls).toEqual([])
  })
})

describe('prompts', () => {
  it('non-TTY without flags uses defaults and never reads stdin', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(['create-kivo', 'my-api', '--skip-git'], {
      cwd,
      stdin: new Readable({ read() {} }),
    })

    expect(result.code).toBe(0)
    expect(result.calls.map((call) => call.cmd)).toEqual(['npm'])
  })

  it('--yes on a TTY never prompts', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(['create-kivo', 'my-api', '--yes', '--skip-git'], {
      cwd,
      isTTY: true,
      stdin: new Readable({ read() {} }),
    })

    expect(result.code).toBe(0)
    expect(result.stdout).not.toContain('Package manager')
    expect(result.stdout).not.toContain('Validation')
  })

  it('answers interactively', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(['create-kivo', 'my-api', '--skip-git'], {
      cwd,
      isTTY: true,
      stdin: Readable.from(['pnpm\n', 'none\n']),
    })
    const manifest = await readJson(join(cwd, 'my-api/.kivo/manifest.json'))

    expect(result.code).toBe(0)
    expect(result.calls.map((call) => call.cmd)).toEqual(['pnpm'])
    expect(manifest.validation).toBe('none')
  })

  it('empty answers accept defaults', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(['create-kivo', 'my-api', '--skip-git'], {
      cwd,
      isTTY: true,
      env: { npm_config_user_agent: 'bun/1.2.0' },
      stdin: Readable.from(['\n', '\n']),
    })
    const manifest = await readJson(join(cwd, 'my-api/.kivo/manifest.json'))

    expect(result.calls.map((call) => call.cmd)).toEqual(['bun'])
    expect(manifest.validation).toBe('zod')
  })

  it('skips prompts that have flags', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(
      ['create-kivo', 'my-api', '--skip-git', '--package-manager', 'yarn'],
      {
        cwd,
        isTTY: true,
        stdin: Readable.from(['none\n']),
      },
    )
    const manifest = await readJson(join(cwd, 'my-api/.kivo/manifest.json'))

    expect(result.calls.map((call) => call.cmd)).toEqual(['yarn'])
    expect(manifest.validation).toBe('none')
  })

  it('re-asks after an invalid answer', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(['create-kivo', 'my-api', '--skip-git'], {
      cwd,
      isTTY: true,
      stdin: Readable.from(['deno\n', 'bun\n', '\n']),
    })

    expect(result.code).toBe(0)
    expect(result.calls.map((call) => call.cmd)).toEqual(['bun'])
    expect(result.stderr).toContain('invalid Package manager "deno"')
    expect(result.stderr).not.toContain('Options:')
  })

  it('exits 2 after 3 invalid answers without a usage dump and writes nothing', async () => {
    const cwd = await makeTempDir()
    const result = await runCli(['create-kivo', 'my-api', '--skip-git'], {
      cwd,
      isTTY: true,
      stdin: Readable.from(['a\n', 'b\n', 'c\n', 'zod\n']),
    })

    expect(result.code).toBe(2)
    expect(result.stderr).not.toContain('Options:')
    expect(result.calls).toEqual([])
    await expect(readFile(join(cwd, 'my-api/package.json'))).rejects.toThrow()
  })

  it('checks the target before prompting', async () => {
    const cwd = await makeTempDir()
    await mkdir(join(cwd, 'my-api'))
    await writeFile(join(cwd, 'my-api/keep.txt'), 'x')
    const result = await runCli(['create-kivo', 'my-api', '--skip-git'], {
      cwd,
      isTTY: true,
      stdin: Readable.from(['pnpm\n', 'none\n']),
    })

    expect(result.code).toBe(2)
    expect(result.stdout).not.toContain('Package manager')
  })
})

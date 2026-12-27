import { spawnSync } from 'node:child_process'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { capabilities } from '../packages/cli/src/capabilities.js'
import type { Manifest } from '../packages/cli/src/manifest.js'
import type { Releases } from '../packages/cli/src/releases.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const makeTempDir = useTempDirs()

const read = (root: string, path: string) => readFile(join(root, path), 'utf8')
const kivo = (root: string, ...args: string[]) => runCli(['kivo', ...args], { cwd: root })

async function makeProject(...flags: string[]) {
  const cwd = await makeTempDir()
  await runCli(['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', ...flags], {
    cwd,
  })
  return join(cwd, 'my-api')
}

const commandsIn = (guide: string) =>
  [...guide.matchAll(/`(kivo (?:g|remove) [^`]+)`/g)].map(([, command]) =>
    [...(command as string).matchAll(/"([^"]+)"|\S+/g)].map(([word, quoted]) => quoted ?? word),
  )

const runtimes: Array<Manifest['runtime']> = ['cloudflare-workers', 'node']

describe('the guide for coding agents', () => {
  it('is the same whatever the project was created with, and CLAUDE.md imports it', async () => {
    const root = await makeProject()
    const other = await makeProject(
      ...['--runtime', 'node', '--validation', 'none', '--package-manager', 'pnpm'],
    )

    expect(await read(other, 'AGENTS.md')).toBe(await read(root, 'AGENTS.md'))
    expect(await read(root, 'CLAUDE.md')).toBe('@AGENTS.md\n')
  })

  it('has every generator', async () => {
    const root = await makeProject()
    const { stdout } = await kivo(root, '--help')
    const generators = [...stdout.matchAll(/^ {2}generate (\S+)/gm)].map(([, kind]) => kind)
    const shown = commandsIn(await read(root, 'AGENTS.md')).filter(([, name]) => name === 'g')

    expect(generators).toContain('mcp-tool')
    expect([...new Set(shown.map(([, , kind]) => kind))].sort()).toEqual(generators.sort())
  })

  it.each(runtimes)('shows commands that work on %s, in the order it shows them', async (on) => {
    const root = await makeProject('--runtime', on)
    const guide = await read(root, 'AGENTS.md')
    for (const [name, { providers }] of Object.entries(capabilities)) {
      const [provider] = Object.entries(providers).find(([, { runtimes }]) =>
        runtimes.includes(on),
      ) as [string, unknown]
      expect(guide).toContain(`- \`${name}\`: `)
      expect(guide).toContain(`\`${provider}\``)
    }
    for (const name of ['queue', 'scheduler', 'events', 'config', 'http', 'websocket', 'mcp']) {
      const added = await kivo(root, 'add', name, '--yes')
      expect(added.code, added.stderr).toBe(0)
    }

    const commands = commandsIn(guide)
    expect(commands.length).toBeGreaterThan(10)
    for (const [, ...args] of commands) {
      const result = await kivo(root, ...args)
      expect(result.code, `${args.join(' ')}\n${result.stderr}`).toBe(0)
      expect(result.stdout, args.join(' ')).toMatch(/^(create|update|delete) /m)
    }
  })

  it('names the two kinds of conflict as the CLI prints them', async () => {
    const root = await makeProject()
    const guide = await read(root, 'AGENTS.md')
    await kivo(root, 'g', 'module', 'users')
    await writeFile(join(root, 'src/modules.generated.ts'), '// mine\n')
    const edited = await kivo(root, 'g', 'module', 'billing', '--json')
    const other = await makeProject()
    await writeFile(join(other, 'src/config.ts'), '// mine\n')
    const unmanaged = await kivo(other, 'add', 'config', '--provider', 'zod', '--json')

    for (const { code, json } of [edited, unmanaged]) {
      expect(code).toBe(3)
      const { changes } = json as { changes: Array<{ type: string; reason: string }> }
      const conflict = changes.find(({ type }) => type === 'conflict')
      expect(guide).toContain(`Exit 3, \`${conflict?.reason}\``)
    }
  })
})

describe('kivo update and the guide', () => {
  const offline: Releases = {
    list: () => Promise.reject(new Error('no network')),
    load: async () => null,
    close: async () => {},
  }
  const update = (root: string) =>
    runCli(['kivo', 'update', '--allow-dirty'], {
      cwd: root,
      releases: offline,
      exec: (cmd, args, cwd) => {
        if (cmd !== 'git') return undefined
        const { status, stdout } = spawnSync('git', args, { cwd, encoding: 'utf8' })
        return { code: status ?? 1, stdout }
      },
    })

  // A project from a release that had no guide, with the given files of its own.
  async function olderProject(own: Record<string, string> = {}) {
    const root = await makeProject()
    const guide = await read(root, 'AGENTS.md')
    const path = join(root, '.kivo/manifest.json')
    const manifest = JSON.parse(await readFile(path, 'utf8'))
    for (const file of ['AGENTS.md', 'CLAUDE.md']) {
      delete manifest.starter[file]
      await rm(join(root, file))
    }
    await writeFile(path, JSON.stringify({ ...manifest, kivo: '0.5.0' }))
    for (const [file, contents] of Object.entries(own)) {
      await writeFile(join(root, file), contents)
    }
    return { root, guide }
  }

  it('adds it to a project from before it existed', async () => {
    const { root, guide } = await olderProject()

    const result = await update(root)

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('create AGENTS.md\ncreate CLAUDE.md\n')
    expect(result.stdout).not.toContain('is yours')
    expect(await read(root, 'AGENTS.md')).toBe(guide)
    expect(await read(root, 'CLAUDE.md')).toBe('@AGENTS.md\n')
  })

  it('never touches an AGENTS.md or CLAUDE.md of your own', async () => {
    const own = { 'AGENTS.md': '# Ours\n', 'CLAUDE.md': '# Ours too\n' }
    const { root } = await olderProject(own)

    for (const _run of ['first', 'second']) {
      const result = await update(root)

      expect(result.code, result.stderr).toBe(0)
      expect(await read(root, 'AGENTS.md')).toBe(own['AGENTS.md'])
      expect(await read(root, 'CLAUDE.md')).toBe(own['CLAUDE.md'])
    }
  })

  it.each([
    ['says how to import it from a CLAUDE.md that does not', '# Ours\n', true],
    ['says nothing when your CLAUDE.md already imports it', '# Ours\n@AGENTS.md\n', false],
  ])('%s', async (_case, claude, hinted) => {
    const { root, guide } = await olderProject({ 'CLAUDE.md': claude })

    const result = await update(root)

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout.includes('Add the line @AGENTS.md')).toBe(hinted)
    expect(await read(root, 'AGENTS.md')).toBe(guide)
    expect(await read(root, 'CLAUDE.md')).toBe(claude)
  })

  it('keeps your notes in it', async () => {
    const root = await makeProject()
    const notes = `${await read(root, 'AGENTS.md')}\nDeploys go through CI.\n`
    await writeFile(join(root, 'AGENTS.md'), notes)
    expect((await kivo(root, 'add', 'config', '--provider', 'zod')).code).toBe(0)

    const result = await update(root)

    expect(result.code, result.stderr).toBe(0)
    expect(await read(root, 'AGENTS.md')).toBe(notes)
  })
})

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { hashContents, type ProjectRender, renderProject } from '@kivojs/cli'
import { describe, expect, it } from 'vitest'
import type { Releases, RenderProject } from '../packages/cli/src/releases.js'
import { cliVersion } from '../packages/cli/src/version.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const makeTempDir = useTempDirs()

const LOGGER = 'src/shared/middleware/logger.middleware.ts'
const ADAPTER = 'src/shared/adapters/console-logger.adapter.ts'
const APP = 'src/app.ts'

type Texts = Record<string, (current: string) => string>
type Json = Record<string, unknown>
type Manifest = { kivo?: string; files: Json; starter?: Json } & Json

const git = (cwd: string, ...args: string[]) =>
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    encoding: 'utf8',
  })

const exec = (cmd: string, args: string[], cwd: string, input?: string) => {
  if (cmd.endsWith('.bin/biome')) return { code: 0, stdout: (input ?? '').replaceAll("'", '"') }
  if (cmd !== 'git') return undefined
  const { status, stdout } = spawnSync('git', args, { cwd, encoding: 'utf8' })
  return { code: status ?? 1, stdout }
}

const read = (root: string, path: string) => readFile(join(root, path), 'utf8')
const edit = async (root: string, path: string, change: (text: string) => string) => {
  const before = await read(root, path)
  const after = change(before)
  expect(after, `the edit applies to ${path}`).not.toBe(before)
  await writeFile(join(root, path), after)
}
const manifestOf = async (root: string): Promise<Manifest> =>
  JSON.parse(await read(root, '.kivo/manifest.json'))
const editManifest = async (root: string, change: (manifest: Manifest) => void) => {
  const manifest = await manifestOf(root)
  change(manifest)
  await writeFile(join(root, '.kivo/manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
}

// A release whose templates differ from this one's in the given files.
function releaseWith(texts: Texts, packages: ProjectRender['packages'] = {}): RenderProject {
  const older = (files: Record<string, string>) =>
    Object.fromEntries(
      Object.entries(files).map(([path, contents]) => [path, texts[path]?.(contents) ?? contents]),
    )
  return (options) => {
    const now = renderProject(options)
    return {
      files: older(now.files),
      starter: older(now.starter),
      packages: { ...now.packages, ...packages },
    }
  }
}

function fakeReleases(byVersion: Record<string, RenderProject>) {
  const loaded: string[] = []
  const releases: Releases = {
    list: async () => Object.keys(byVersion),
    load: async (version) => {
      loaded.push(version)
      return byVersion[version] ?? null
    },
    close: async () => {},
  }
  return { releases, loaded }
}

const offline: Releases = {
  list: () => Promise.reject(new Error('no network')),
  load: async () => null,
  close: async () => {},
}

async function makeProject(...commands: string[]) {
  const cwd = await makeTempDir()
  await runCli(['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git'], { cwd })
  const root = join(cwd, 'my-api')
  for (const command of ['add logger --provider console', ...commands]) {
    const result = await runCli(['kivo', ...command.split(' ')], { cwd: root })
    expect(result.code, result.stderr).toBe(0)
  }
  return root
}

// Turns a fresh project into one that 0.5.0 wrote with those templates.
async function age(root: string, texts: Texts) {
  const manifest = await manifestOf(root)
  manifest.kivo = '0.5.0'
  for (const [path, older] of Object.entries(texts)) {
    const contents = older(await read(root, path))
    await writeFile(join(root, path), contents)
    const record = path in manifest.files ? manifest.files : (manifest.starter as Json)
    record[path] = hashContents(contents)
  }
  await writeFile(join(root, '.kivo/manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
}

function commit(root: string) {
  git(root, 'init', '-q')
  git(root, 'add', '-A')
  expect(git(root, 'commit', '-qm', 'before').status).toBe(0)
}

const status = (root: string) => git(root, 'status', '--porcelain').stdout.trim()

const update = (root: string, releases: Releases = offline, ...flags: string[]) =>
  runCli(['kivo', 'update', ...flags], { cwd: root, exec, releases })

const changeOf = (json: unknown, path: string) =>
  (json as { changes: Array<{ path: string; type: string; reason?: string }> }).changes.find(
    (change) => change.path === path,
  )

// The older template of a file: one more line at the top.
const olderLogger = (text: string) => `// v0.5\n${text}`

async function agedProject(texts: Texts = { [LOGGER]: olderLogger }) {
  const root = await makeProject()
  const current = Object.fromEntries(
    await Promise.all(
      Object.keys(texts).map(async (path) => [path, await read(root, path)] as const),
    ),
  )
  await age(root, texts)
  return { root, current, ...fakeReleases({ '0.5.0': releaseWith(texts) }) }
}

describe('kivo update', () => {
  it('brings untouched files to the new templates without asking npm', async () => {
    const { root, current } = await agedProject({
      [LOGGER]: olderLogger,
      [APP]: (text) => text.replace("status: 'ok'", "status: 'up'"),
    })
    commit(root)

    const result = await update(root)

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain(`updated to kivo ${await cliVersion()}: 2 updated, 0 kept`)
    expect(result.stdout).toContain(`update ${LOGGER}`)
    expect(result.stdout).toContain('undo: git stash -u')
    expect(result.stderr).toBe('')
    expect(await read(root, LOGGER)).toBe(current[LOGGER])
    expect(await read(root, APP)).toBe(current[APP])
    const { kivo, files, starter } = await manifestOf(root)
    expect(kivo).toBe(await cliVersion())
    expect(files[LOGGER]).toBe(hashContents(current[LOGGER] as string))
    expect(starter?.[APP]).toBe(hashContents(current[APP] as string))
  })

  it('has nothing to do the second time', async () => {
    const { root } = await agedProject()
    commit(root)
    await update(root)
    commit(root)

    const result = await update(root)

    expect(result.code).toBe(0)
    expect(result.stdout).toBe(`already up to date with kivo ${await cliVersion()}\n`)
    expect(status(root)).toBe('')
  })

  it('keeps an edited file whose template did not change, without asking npm', async () => {
    const { root } = await agedProject()
    await edit(root, ADAPTER, (text) => `${text}// mine\n`)
    await edit(root, APP, (text) => text.replace('/health', '/healthz'))
    commit(root)

    const result = await update(root, offline, '--json')

    expect(result.code).toBe(0)
    for (const path of [ADAPTER, APP]) {
      expect(changeOf(result.json, path)).toEqual({
        type: 'keep',
        path,
        reason: 'edited, template unchanged',
      })
    }
    expect(await read(root, ADAPTER)).toMatch(/\/\/ mine\n$/)
    expect(await read(root, APP)).toContain('/healthz')
  })

  it('merges when you and kivo changed different lines', async () => {
    const { root, current, releases } = await agedProject()
    await edit(root, LOGGER, (text) => `${text}// mine\n`)
    commit(root)

    const result = await update(root, releases)

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain(`merge ${LOGGER}`)
    expect(await read(root, LOGGER)).toBe(`${current[LOGGER]}// mine\n`)
    const add = await runCli(['kivo', 'add', 'cors', '--provider', 'hono'], { cwd: root })
    expect(add.code).toBe(0)
    expect(add.stdout).toContain(`keep ${LOGGER}`)
  })

  it('marks the lines both changed, like git, and is done once they are resolved', async () => {
    const { root, current, releases } = await agedProject({
      [LOGGER]: olderLogger,
      [ADAPTER]: (text) => `// v0.5\n${text}`,
    })
    await edit(root, LOGGER, (text) => text.replace('// v0.5', '// mine'))
    commit(root)

    const result = await update(root, releases)

    expect(result.code).toBe(3)
    expect(result.stdout).toContain('1 updated, 0 kept as you edited them, 1 with conflicts')
    expect(result.stdout.trim().split('\n').at(-1)).toContain(`conflict ${LOGGER}`)
    expect(await read(root, LOGGER)).toBe(
      `<<<<<<< yours\n// mine\n=======\n>>>>>>> kivo ${await cliVersion()}\n${current[LOGGER]}`,
    )
    expect(await read(root, ADAPTER)).toBe(current[ADAPTER])

    await writeFile(join(root, LOGGER), `// mine\n${current[LOGGER]}`)
    commit(root)
    const again = await update(root)
    expect(again.code).toBe(0)
    expect(again.stdout).toContain('already up to date')
    expect(await read(root, LOGGER)).toBe(`// mine\n${current[LOGGER]}`)
  })

  it('--dry-run shows the same plan and writes nothing, also with uncommitted work', async () => {
    const { root, releases } = await agedProject()
    commit(root)
    await edit(root, LOGGER, (text) => text.replace('// v0.5', '// mine'))
    const before = [await read(root, LOGGER), await read(root, '.kivo/manifest.json')]

    const result = await update(root, releases, '--dry-run')

    expect(result.code).toBe(3)
    expect(result.stdout).toContain('would update to kivo')
    expect(result.stdout).toContain(`conflict ${LOGGER}: you and kivo changed the same lines`)
    expect(result.stdout).not.toContain('undo:')
    expect([await read(root, LOGGER), await read(root, '.kivo/manifest.json')]).toEqual(before)
  })

  it('gives a file you only reformatted the new template in your format', async () => {
    const { root, current, releases } = await agedProject()
    await mkdir(join(root, 'node_modules/.bin'), { recursive: true })
    await writeFile(join(root, 'node_modules/.bin/biome'), '')
    await edit(root, LOGGER, (text) => text.replaceAll("'", '"'))
    commit(root)

    const result = await update(root, releases)

    expect(result.code, result.stdout).toBe(0)
    expect(result.stdout).toContain(`update ${LOGGER}`)
    expect(await read(root, LOGGER)).toBe((current[LOGGER] as string).replaceAll("'", '"'))
  })
})

describe('git safety', () => {
  it('refuses uncommitted changes, unless told otherwise', async () => {
    const { root } = await agedProject()
    commit(root)
    await writeFile(join(root, 'notes.md'), 'mine\n')

    const refused = await update(root)

    expect(refused.code).toBe(2)
    expect(refused.stderr).toContain('uncommitted changes')
    expect(status(root)).toBe('?? notes.md')
    const allowed = await update(root, offline, '--allow-dirty')
    expect(allowed.code).toBe(0)
    expect(allowed.stdout).not.toContain('undo:')
  })

  it('refuses a project outside git, unless told otherwise', async () => {
    const { root } = await agedProject()
    const before = await read(root, LOGGER)

    const refused = await update(root)

    expect(refused.code).toBe(2)
    expect(refused.stderr).toContain('not in a git repository')
    expect(await read(root, LOGGER)).toBe(before)
    expect((await update(root, offline, '--allow-dirty')).code).toBe(0)
  })

  it('is undone by the command it prints', async () => {
    const { root } = await agedProject()
    await editManifest(root, ({ files }) => {
      delete files[ADAPTER]
    })
    await rm(join(root, ADAPTER))
    commit(root)
    const before = await read(root, LOGGER)
    await update(root)
    expect(existsSync(join(root, ADAPTER))).toBe(true)

    git(root, 'stash', '-u')

    expect(status(root)).toBe('')
    expect(await read(root, LOGGER)).toBe(before)
    expect(existsSync(join(root, ADAPTER))).toBe(false)
  })
})

describe('the original of an edited file', () => {
  it('missing, leaves the file alone and applies the rest, until a run finds it', async () => {
    const { root, current, releases } = await agedProject({
      [LOGGER]: olderLogger,
      [ADAPTER]: (text) => `// v0.5\n${text}`,
    })
    await edit(root, LOGGER, (text) => `${text}// mine\n`)
    commit(root)
    const mine = await read(root, LOGGER)

    const result = await update(root, offline)

    expect(result.code).toBe(3)
    expect(result.stderr).toContain('could not compare with the older kivo from npm: no network')
    expect(result.stdout).toContain(`conflict ${LOGGER}: edited, its template changed`)
    expect(result.stdout).toContain('-// v0.5')
    expect(await read(root, LOGGER)).toBe(mine)
    expect(await read(root, ADAPTER)).toBe(current[ADAPTER])

    // The project now carries this version, so the search has to go past it.
    commit(root)
    const online = await update(root, releases)
    expect(online.code, online.stdout).toBe(0)
    expect(await read(root, LOGGER)).toBe(`${current[LOGGER]}// mine\n`)
  })

  it('is looked for from the last release that wrote to the project, back', async () => {
    const texts = { [LOGGER]: olderLogger }
    const { root } = await agedProject(texts)
    await edit(root, LOGGER, (text) => `${text}// mine\n`)
    await editManifest(root, (manifest) => {
      manifest.kivo = '0.4.10'
    })
    commit(root)
    const other = releaseWith({ [LOGGER]: (text) => `// other\n${text}` })
    const { releases, loaded } = fakeReleases({
      '0.4.2': releaseWith(texts),
      '0.4.9': releaseWith(texts),
      '0.4.10': other,
      '0.5.0': other,
      '0.4.10-beta.1': other,
    })

    const result = await update(root, releases)

    expect(result.code, result.stdout).toBe(0)
    expect(loaded).toEqual(['0.4.10', '0.4.9'])
  })

  it('is found past a release with the same package.json, but not before the project', async () => {
    const texts: Texts = {
      [LOGGER]: olderLogger,
      'package.json': (text) => text.replace(/"hono": "[^"]+"/, '"hono": "4.0.0"'),
    }
    const root = await makeProject()
    await age(root, { ...texts, [ADAPTER]: (text) => `// unknown\n${text}` })
    await edit(root, LOGGER, (text) => `${text}// mine\n`)
    await edit(root, ADAPTER, (text) => `${text}// mine\n`)
    commit(root)
    const hono = { hono: { version: '4.0.0', dev: false } }
    const { releases, loaded } = fakeReleases({
      '0.3.0': releaseWith({}),
      '0.4.0': releaseWith({}),
      '0.4.9': releaseWith(texts, hono),
      '0.5.0': releaseWith({ ...texts, [LOGGER]: (text) => `// other\n${text}` }, hono),
    })

    const result = await update(root, releases)

    expect(result.stdout).toContain(`merge ${LOGGER}`)
    expect(result.stdout).toContain(`conflict ${ADAPTER}: edited, its template changed`)
    expect(loaded).toEqual(['0.5.0', '0.4.9', '0.4.0'])
  })

  it('skips a release that cannot render the project', async () => {
    const texts = { [LOGGER]: olderLogger }
    const { root } = await agedProject(texts)
    await edit(root, LOGGER, (text) => `${text}// mine\n`)
    commit(root)
    const { releases } = fakeReleases({
      '0.4.0': releaseWith(texts),
      '0.5.0': () => {
        throw new Error('unknown capability')
      },
    })

    expect((await update(root, releases)).code).toBe(0)
  })

  it('is found for the starter files you adapted after changing a setting', async () => {
    const root = await makeProject('set validation none', 'set runtime node')
    await edit(root, 'tsconfig.json', (text) => text.replace('@cloudflare/workers-types', 'node'))
    await edit(root, 'package.json', (text) => text.replace('wrangler dev', 'tsx src/index.ts'))
    commit(root)

    const result = await update(root, offline, '--json')

    expect(result.code, result.stderr).toBe(0)
    expect(changeOf(result.json, 'tsconfig.json')).toMatchObject({ type: 'keep' })
    expect(result.stderr).toBe('')
  })

  it.each([
    [
      'the Node entry you wired by hand',
      ['add config --provider zod', 'set runtime node'],
      'src/index.ts',
      ['add scheduler --provider native', 'add websocket --provider hono'],
    ],
    [
      'a module you wired by hand',
      ['g module billing'],
      'src/modules/billing/billing.module.ts',
      ['g controller billing'],
    ],
  ])('is found for %s', async (_case, before, path, after) => {
    const root = await makeProject(...before)
    await edit(root, path, (text) => `${text}// mine\n`)
    for (const command of after) {
      const result = await runCli(['kivo', ...command.split(' ')], { cwd: root })
      expect(result.code, result.stderr).toBe(0)
    }
    commit(root)

    const result = await update(root, offline, '--json')

    expect(result.code).toBe(0)
    expect(changeOf(result.json, path)).toMatchObject({ type: 'keep' })
  })
})

describe('files that come and go', () => {
  it('does not bring back a starter file you deleted', async () => {
    const { root } = await agedProject()
    await rm(join(root, 'src/app.test.ts'))
    commit(root)

    const result = await update(root)

    expect(result.code).toBe(0)
    expect(existsSync(join(root, 'src/app.test.ts'))).toBe(false)
  })

  it('stops with 4 when a managed file is missing', async () => {
    const { root } = await agedProject()
    await rm(join(root, ADAPTER))
    commit(root)

    expect((await update(root)).code).toBe(4)
    expect(status(root)).toBe('')
  })

  it.each([
    ['managed', ADAPTER, 'files'],
    ['starter', 'src/app.test.ts', 'starter'],
  ] as const)('creates a %s file that is new in this release', async (_case, path, record) => {
    const { root } = await agedProject()
    const contents = await read(root, path)
    await editManifest(root, (manifest) => {
      delete manifest[record]?.[path]
    })
    await rm(join(root, path))
    commit(root)

    const result = await update(root)

    expect(result.stdout).toContain(`create ${path}`)
    expect(await read(root, path)).toBe(contents)
    expect((await manifestOf(root))[record]?.[path]).toBe(hashContents(contents))
  })

  it('writes nothing when a new managed file would replace one of yours', async () => {
    const { root } = await agedProject()
    await editManifest(root, ({ files }) => {
      delete files[ADAPTER]
    })
    await writeFile(join(root, ADAPTER), 'export const mine = 1\n')
    commit(root)

    const result = await update(root)

    expect(result.code).toBe(3)
    expect(result.stdout).toContain('nothing was updated')
    expect(result.stdout).toContain(`conflict ${ADAPTER}: file exists and is not managed by kivo`)
    expect(status(root)).toBe('')
  })

  it('removes a file kivo no longer generates, and lets go of one you edited', async () => {
    const { root } = await agedProject()
    const [unused, mine] = ['src/shared/unused.ts', 'src/shared/mine.ts']
    await editManifest(root, ({ files }) => {
      for (const path of [unused, mine]) files[path] = hashContents('export {}\n')
    })
    await writeFile(join(root, unused), 'export {}\n')
    await writeFile(join(root, mine), 'export const mine = 1\n')
    commit(root)

    const result = await update(root)

    expect(result.code).toBe(0)
    expect(existsSync(join(root, unused))).toBe(false)
    expect(await read(root, mine)).toBe('export const mine = 1\n')
    const { files } = await manifestOf(root)
    expect([unused in files, mine in files]).toEqual([false, false])
  })
})

describe('package.json', () => {
  const PACKAGE = 'package.json'
  const pinsOf = (...entries: Array<[string, string]>) =>
    Object.fromEntries(entries.map(([name, version]) => [name, { version, dev: false }]))
  const pkgOf = async (root: string) => JSON.parse(await read(root, PACKAGE))
  const setPackage = (root: string, change: (pkg: Record<string, Json>) => void) =>
    edit(root, PACKAGE, (text) => {
      const pkg = JSON.parse(text)
      change(pkg)
      return `${JSON.stringify(pkg, null, 2)}\n`
    })
  const olderStarter = (text: string) =>
    text.replace(/"hono": "[^"]+"/, '"hono": "4.0.0"').replace('"vitest run"', '"vitest"')

  async function projectWithOlderPackages() {
    const root = await makeProject()
    const now = await pkgOf(root)
    await age(root, { [PACKAGE]: olderStarter })
    const release = releaseWith({ [PACKAGE]: olderStarter }, pinsOf(['hono', '4.0.0']))
    return { root, now, ...fakeReleases({ '0.5.0': release }) }
  }

  it('raises the versions and scripts kivo set, and says to install', async () => {
    const { root, now, releases } = await projectWithOlderPackages()
    await setPackage(root, (pkg) => {
      pkg.dependencies = { ...pkg.dependencies, hono: '^4.0.0', mine: '1.0.0' }
    })
    commit(root)

    const result = await update(root, releases)

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('install: npm install')
    expect(await pkgOf(root)).toEqual({
      ...now,
      dependencies: { ...now.dependencies, hono: `^${now.dependencies.hono}`, mine: '1.0.0' },
    })
    commit(root)
    expect((await update(root)).stdout).toContain('already up to date')
  })

  it.each([
    ['older', '4.0.1', 'kept hono 4.0.1, kivo uses'],
    ['newer', '99.0.0', ''],
    ['a range', '>=4', ''],
    ['a workspace address', 'workspace:*', ''],
  ])('keeps a version you chose: %s', async (_case, version, warning) => {
    const { root, releases } = await projectWithOlderPackages()
    await setPackage(root, (pkg) => {
      pkg.dependencies = { ...pkg.dependencies, hono: version }
    })
    commit(root)

    const result = await update(root, releases)

    expect(result.code).toBe(0)
    expect((await pkgOf(root)).dependencies.hono).toBe(version)
    expect(result.stderr).toContain(warning)
  })

  it('keeps a script you changed', async () => {
    const { root, releases } = await projectWithOlderPackages()
    await setPackage(root, (pkg) => {
      pkg.scripts = { ...pkg.scripts, test: 'vitest --ui' }
    })
    commit(root)

    await update(root, releases)

    expect((await pkgOf(root)).scripts.test).toBe('vitest --ui')
  })

  it('adds a package that is new in this release, not one you removed', async () => {
    const without = (name: string) => (text: string) => {
      const pkg = JSON.parse(text)
      delete pkg.devDependencies[name]
      return `${JSON.stringify(pkg, null, 2)}\n`
    }
    const root = await makeProject()
    const now = await pkgOf(root)
    await age(root, { [PACKAGE]: without('vitest') })
    await edit(root, PACKAGE, without('@biomejs/biome'))
    commit(root)
    const release: RenderProject = (options) => {
      const { vitest: _vitest, ...packages } = renderProject(options).packages
      return { ...releaseWith({ [PACKAGE]: without('vitest') })(options), packages }
    }

    const result = await update(root, fakeReleases({ '0.5.0': release }).releases)

    expect(result.code, result.stderr).toBe(0)
    const { devDependencies } = await pkgOf(root)
    expect(devDependencies.vitest).toBe(now.devDependencies.vitest)
    expect(devDependencies).not.toHaveProperty('@biomejs/biome')
  })

  it('never renames the Worker', async () => {
    const { root } = await agedProject({
      'wrangler.jsonc': (text) => text.replace(/"compatibility_date": "[^"]+"/, '"old": 1'),
    })
    await setPackage(root, (pkg) => Object.assign(pkg, { name: '@acme/api' }))
    commit(root)

    const result = await update(root)

    expect(result.code, result.stdout).toBe(0)
    expect(await read(root, 'wrangler.jsonc')).toContain('"name": "my-api"')
    expect(await read(root, 'wrangler.jsonc')).toContain('compatibility_date')
    expect((await pkgOf(root)).name).toBe('@acme/api')
  })
})

describe('usage', () => {
  it.each([
    [['--force'], '--force is not valid for update'],
    [['--verify'], '--verify is not valid for update'],
    [['now'], 'unexpected arguments: now'],
  ])('refuses %s', async (args, message) => {
    const root = await makeProject()
    const result = await runCli(['kivo', 'update', ...args], { cwd: root })

    expect(result.code).toBe(2)
    expect(result.stderr).toContain(message)
  })

  it('--allow-dirty belongs to update only', async () => {
    const root = await makeProject()
    const result = await runCli(['kivo', 'g', 'module', 'users', '--allow-dirty'], { cwd: root })

    expect(result.code).toBe(2)
  })
})

describe('renderProject', () => {
  const both = [
    'add config --provider zod',
    'add cors --provider hono',
    'add rate-limit --provider memory',
    'add events --provider memory',
    'add scheduler --provider native',
    'add resilience --provider native',
    'add http --provider fetch',
    'add telemetry --provider otel',
    'add mcp --provider hono',
    'add openapi --provider zod-openapi',
    'add mail --provider resend',
  ]
  const generators = [
    'g listener user-created',
    'g job send-mail',
    'g schedule cleanup --cron 0_*_*_*_*',
    'g http-client github --base-url https://api.github.com',
    'g websocket chat',
    'g websocket account --protected',
    'g mcp-tool lookup',
    'g resource products --crud --adapter db --protected',
    'g resource notes --no-tests',
    'g module billing',
    'g port billing/gateway',
    'g use-case billing/charge --uses gateway',
    'g adapter billing/stripe --port gateway',
    'g controller billing',
  ]

  // An update deletes the unedited files it does not render, so a generator missing from
  // renderProject would delete what it wrote.
  it.each([
    [
      'workers',
      [
        ...both,
        'add db --provider drizzle-d1',
        'add auth --provider better-auth',
        'add cache --provider kv',
        'add queue --provider cloudflare-queues',
        'add storage --provider r2-binding',
        'add websocket --provider durable-objects',
        'add ai --provider workers-ai',
        ...generators,
      ],
    ],
    [
      'node',
      [
        'set runtime node',
        ...both,
        'add db --provider prisma',
        'add auth --provider clerk',
        'add cache --provider redis',
        'add queue --provider bullmq',
        'add storage --provider fs',
        'add websocket --provider hono',
        'add ai --provider anthropic',
        ...generators,
      ],
    ],
  ])('has every file kivo wrote to a %s project, as it wrote it', async (_case, commands) => {
    const cwd = await makeTempDir()
    await runCli(['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git'], { cwd })
    const root = join(cwd, 'my-api')
    for (const command of commands) {
      const args = command.split(' ').map((arg) => arg.replaceAll('_', ' '))
      const result = await runCli(['kivo', ...args], { cwd: root })
      expect(result.code, `${command}: ${result.stderr}`).toBe(0)
    }
    const manifest = await manifestOf(root)

    const project = renderProject({
      name: 'my-api',
      manifest: manifest as Parameters<RenderProject>[0]['manifest'],
    })

    const rendered = { ...project.starter, ...project.files }
    const hashes = Object.keys(manifest.files).map((path) => [
      path,
      hashContents(rendered[path] ?? 'missing'),
    ])
    expect(Object.fromEntries(hashes)).toEqual(manifest.files)
    expect(Object.keys(project.files).filter((path) => !(path in manifest.files))).toEqual([])
    expect(Object.values(project.packages).map(({ version }) => version)).toSatisfy(
      (pins: string[]) => pins.every((version) => /^\d+\.\d+\.\d+/.test(version)),
    )
  })
})

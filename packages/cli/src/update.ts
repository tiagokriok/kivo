import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGENTS_IMPORT, AGENTS_PATH, CLAUDE_PATH } from './agents-templates.js'
import { DEPLOY_INPUTS, DEPLOY_PATHS } from './deploy-docker-templates.js'
import { unifiedDiff } from './diff.js'
import { detectFormatter, formatRendered } from './format.js'
import { exists, readIfExists, readPackageJson } from './fs-utils.js'
import { type CliIo, UsageError } from './io.js'
import { type Manifest, runtimes } from './manifest.js'
import type { PlannedChange } from './plan.js'
import { applyPlan } from './project.js'
import { type ProjectRender, renderProject } from './project-files.js'
import { npmReleases, type Releases, type RenderProject } from './releases.js'
import { hashContents, moduleFilePath } from './render.js'
import { assertNoDrift, assertWithinRoot } from './safety.js'
import { installHint } from './set.js'
import { NODE_ENTRY_PATH } from './templates.js'
import { comparePackages, type PackagesPlan, updatePackageJson } from './update-packages.js'
import { detectPackageManager } from './verify.js'
import { cliVersion, isNewer } from './version.js'
import { websocketTestFilePath } from './websocket-templates.js'

const PACKAGE_JSON = 'package.json'
const PNPM_WORKSPACE = 'pnpm-workspace.yaml'
// The first release. Manifests from before the version was recorded belong to it.
const FIRST_RELEASE = '0.6.0'

export type UpdateOptions = { dryRun: boolean; allowDirty: boolean }

export type UpdateResult = {
  changes: PlannedChange[]
  message: string
  hints: string[]
  warnings: string[]
}

type Update = Extract<PlannedChange, { type: 'update' }>
type Edited = { path: string; current: string; recorded: string }

const textOf = (render: ProjectRender, path: string) => render.files[path] ?? render.starter[path]

function without(manifest: Manifest, names: string[]): Manifest {
  const kept = Object.entries(manifest.capabilities).filter(([name]) => !names.includes(name))
  return { ...manifest, capabilities: Object.fromEntries(kept) }
}

function subsets<T>([first, ...rest]: T[]): T[][] {
  if (first === undefined) return [[]]
  const smaller = subsets(rest)
  return [...smaller, ...smaller.map((set) => [first, ...set])]
}

// `set runtime` and `set validation` leave the starter files to you, so those may come from another
// setting than the current one.
const starterWriters = (manifest: Manifest): Manifest[] =>
  runtimes.options.flatMap((runtime) =>
    (['zod', 'none'] as const).map((validation) => ({
      ...manifest,
      runtime,
      validation,
      modules: {},
      capabilities: {},
    })),
  )

// A few files are left as they were when a command would rewire them after you edited them. The
// manifest then describes more than the file has, so the original comes from a smaller manifest.
function possibleWriters(path: string, manifest: Manifest): Manifest[] {
  if (!(path in manifest.files) && manifest.starter?.[path] && path !== NODE_ENTRY_PATH) {
    return [manifest, ...starterWriters(manifest)]
  }
  if (path === NODE_ENTRY_PATH && manifest.runtime === 'node') {
    const wired = ['scheduler', 'telemetry', 'websocket'].filter((n) => manifest.capabilities[n])
    return subsets(wired).map((names) => without(manifest, names))
  }
  if (DEPLOY_PATHS.includes(path)) {
    const installed = DEPLOY_INPUTS.filter((name) => manifest.capabilities[name])
    return subsets(installed).map((names) => without(manifest, names))
  }
  const module = Object.entries(manifest.modules).find(([name]) => moduleFilePath(name) === path)
  if (module && !module[1].resource && module[1].controllers.length > 0) {
    const [name, entry] = module
    const unwired = { ...manifest.modules, [name]: { ...entry, controllers: [] } }
    return [manifest, { ...manifest, modules: unwired }]
  }
  if (manifest.websockets.some(({ name }) => websocketTestFilePath(name) === path)) {
    return [
      manifest,
      ...['hono', 'durable-objects'].map((provider) => ({
        ...manifest,
        capabilities: { ...manifest.capabilities, websocket: { provider } },
      })),
    ]
  }
  return [manifest]
}

async function rendererOptions(root: string, manifest: Manifest) {
  // The Worker's name wins over the package's: writing another one would deploy a second Worker.
  const wrangler =
    manifest.runtime === 'node' ? null : await readIfExists(join(root, 'wrangler.jsonc'))
  const worker = /^\s*"name"\s*:\s*"([^"]+)"/m.exec(wrangler ?? '')?.[1]
  const name = worker ?? String((await readPackageJson(root))?.name ?? '')
  const pnpm =
    manifest.starter?.[PNPM_WORKSPACE] !== undefined && (await exists(join(root, PNPM_WORKSPACE)))
  return { name, packageManager: pnpm ? 'pnpm' : await detectPackageManager(root) }
}

async function assertCleanGit(root: string, io: CliIo): Promise<void> {
  const status = await io.exec?.('git', ['status', '--porcelain', '--', '.'], {
    cwd: root,
    quiet: true,
  })
  if (status?.code !== 0) {
    throw new UsageError(
      'not in a git repository, so an update could not be undone. Commit the project first, or pass --allow-dirty',
    )
  }
  if (status.stdout.trim() !== '') {
    throw new UsageError(
      'the project has uncommitted changes. Commit or stash them first, so the update can be reviewed and undone on its own, or pass --allow-dirty',
    )
  }
}

type Merged = { contents: string; conflicts: boolean }

async function mergeFile(
  texts: { yours: string; original: string; template: string },
  version: string,
  io: CliIo,
): Promise<Merged> {
  const dir = await mkdtemp(join(tmpdir(), 'kivo-merge-'))
  try {
    const names = ['yours', 'original', 'template'] as const
    await Promise.all(names.map((name) => writeFile(join(dir, name), texts[name])))
    const labels = ['yours', 'original', `kivo ${version}`].flatMap((label) => ['-L', label])
    const result = await io.exec?.('git', ['merge-file', '-p', ...labels, ...names], { cwd: dir })
    // The exit code is the number of conflicts, up to 127. Above that git failed.
    if (!result || result.code > 127 || (result.code !== 0 && result.stdout === '')) {
      throw new Error('git merge-file failed, is git installed?')
    }
    return { contents: result.stdout, conflicts: result.code !== 0 }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// Newest first. A release after the last one that wrote to the project cannot be the origin of
// anything in it.
async function olderReleases(releases: Releases, manifest: Manifest, own: string) {
  const last = manifest.kivo ?? FIRST_RELEASE
  const published = await releases.list()
  return published
    .filter((version) => !version.includes('-') && isNewer(own, version) && !isNewer(version, last))
    .sort((a, b) => (isNewer(a, b) ? -1 : 1))
}

export async function updateProject(
  root: string,
  manifest: Manifest,
  options: UpdateOptions,
  io: CliIo,
): Promise<UpdateResult> {
  await assertNoDrift(root, manifest.files)
  const version = await cliVersion()
  const naming = await rendererOptions(root, manifest)
  const formatter = await detectFormatter(root)
  const format = async (path: string, contents: string) =>
    (await formatRendered(formatter, root, { [path]: contents }, io))[path] ?? contents
  const renderOwn: RenderProject = (input) => renderProject(input, io.capabilities)
  const own = renderOwn({ ...naming, manifest })
  const paths = [...new Set([...Object.keys(own.files), ...Object.keys(own.starter)])]
  const gone = Object.keys(manifest.files).filter((path) => textOf(own, path) === undefined)
  await assertWithinRoot(root, [...paths, ...gone])

  const changes: PlannedChange[] = []
  const writes: PlannedChange[] = []
  const files = { ...manifest.files }
  const starter = manifest.starter && { ...manifest.starter }
  const record = (path: string, contents: string) => {
    if (path in own.files || path in files) files[path] = hashContents(contents)
    else if (starter) starter[path] = hashContents(contents)
  }
  const write = (change: PlannedChange) => {
    changes.push(change)
    writes.push(change)
  }
  const replace = (path: string, current: string, contents: string): Update => ({
    type: 'update',
    path,
    expectedSha256: hashContents(current),
    contents,
  })

  // The manifest and the text a release wrote a file from, when its hash is the recorded one.
  const findOriginal = async (render: RenderProject, { path, recorded }: Edited) => {
    for (const writer of possibleWriters(path, manifest)) {
      const project = tryRender(render, { ...naming, manifest: writer })
      const text = project && textOf(project, path)
      if (!text) continue
      const formatted = await format(path, text)
      if ([text, formatted].some((contents) => hashContents(contents) === recorded)) {
        return { writer, text: formatted }
      }
    }
    return null
  }

  const plan = async (path: string): Promise<Edited | null> => {
    const template = textOf(own, path) as string
    const managed = path in own.files || path in manifest.files
    const recorded = manifest.files[path] ?? manifest.starter?.[path]
    const current = await readIfExists(join(root, path))
    if (current === null) {
      if (recorded !== undefined) {
        changes.push({ type: 'skip', path, reason: 'you deleted it' })
      } else if (managed || starter) {
        const contents = await format(path, template)
        record(path, contents)
        write({ type: 'create', path, contents })
      }
      return null
    }
    const untouched = hashContents(current) === recorded
    const upToDate = untouched && hashContents(template) === recorded
    const contents = upToDate ? current : await format(path, template)
    if (current === contents || current === template) {
      if (recorded !== undefined || managed) record(path, current)
      changes.push({ type: 'skip', path, reason: 'up to date' })
      return null
    }
    if (untouched) {
      record(path, contents)
      write(replace(path, current, contents))
      return null
    }
    if (recorded === undefined) {
      changes.push(
        managed
          ? {
              type: 'conflict',
              path,
              reason: 'file exists and is not managed by kivo',
              edited: false,
            }
          : { type: 'keep', path, reason: 'not recorded by kivo' },
      )
      return null
    }
    return { path, current, recorded }
  }

  const candidates = await Promise.all(
    paths.filter((path) => path !== PACKAGE_JSON).map((path) => plan(path)),
  )
  const unmanaged = changes.filter((change) => change.type === 'conflict')
  if (unmanaged.length > 0) {
    return { changes: unmanaged, message: 'nothing was updated', hints: [], warnings: [] }
  }

  const undecided: Edited[] = []
  for (const edited of candidates) {
    if (!edited) continue
    if (await findOriginal(renderOwn, edited)) {
      changes.push({ type: 'keep', path: edited.path, reason: 'edited, template unchanged' })
    } else undecided.push(edited)
  }
  for (const path of gone) {
    const current = (await readIfExists(join(root, path))) ?? ''
    const recorded = manifest.files[path] ?? ''
    delete files[path]
    if (hashContents(current) === recorded) {
      write({ type: 'delete', path, expectedSha256: recorded })
    } else {
      changes.push({ type: 'keep', path, reason: 'edited, kivo no longer generates it' })
    }
  }

  const packageJson = await readIfExists(join(root, PACKAGE_JSON))
  const packages: PackagesPlan = packageJson
    ? comparePackages(packageJson, own)
    : { outdated: [], missing: [], scripts: [] }
  const createdWith = manifest.starter?.[PACKAGE_JSON]
  const isOrigin = (render: RenderProject) =>
    starterWriters(manifest).some((writer) => {
      const text = tryRender(render, { ...naming, manifest: writer })?.starter[PACKAGE_JSON]
      return text !== undefined && hashContents(text) === createdWith
    })
  let origin = isOrigin(renderOwn) ? own : undefined
  const pins: ProjectRender['packages'][] = []

  const warnings: string[] = []
  const pendingPackages = packages.outdated.length + packages.missing.length > 0
  const pending = pendingPackages || packages.scripts.length > 0
  let searched = true
  if (undecided.length > 0 || (!origin && pending)) {
    const releases = io.releases ?? (io.exec && npmReleases(io.exec))
    try {
      if (!releases) throw new Error('cannot run npm')
      for (const older of await olderReleases(releases, manifest, version)) {
        const render = await releases.load(older)
        if (!render) continue
        const whole = tryRender(render, { ...naming, manifest })
        if (!whole) continue
        if (isOrigin(render)) origin ??= whole
        // Several releases can write the same package.json. The project did not exist before them.
        else if (origin && origin !== own) break
        pins.push(whole.packages)
        for (const edited of [...undecided]) {
          const original = await findOriginal(render, edited)
          if (!original) continue
          const next = textOf(renderOwn({ ...naming, manifest: original.writer }), edited.path)
          const template = await format(edited.path, next ?? '')
          await merge(edited, original.text, template)
          undecided.splice(undecided.indexOf(edited), 1)
        }
        if (undecided.length === 0 && (origin || !pending)) break
      }
    } catch (error) {
      searched = false
      warnings.push(
        `could not compare with the older kivo from npm: ${(error as Error).message}. Edited files with a new template and package versions were left as they are, run the update again to finish`,
      )
    } finally {
      await releases?.close()
    }
  }

  async function merge({ path, current }: Edited, original: string, template: string) {
    const merged = await mergeFile({ yours: current, original, template }, version, io)
    record(path, template)
    if (merged.contents === current) {
      changes.push({ type: 'keep', path, reason: 'already has the changes' })
      return
    }
    const change = replace(path, current, merged.contents)
    writes.push(change)
    if (merged.conflicts) {
      const reason = options.dryRun
        ? 'you and kivo changed the same lines'
        : 'you and kivo changed the same lines, resolve the markers in the file'
      changes.push({ type: 'conflict', path, reason, edited: true })
    } else changes.push(merged.contents === template ? change : { ...change, type: 'merge' })
  }

  for (const { path, current } of undecided) {
    changes.push({
      type: 'conflict',
      path,
      reason: 'edited, its template changed and the original was not found. Your file was kept',
      edited: true,
      diff: unifiedDiff(path, current, await format(path, textOf(own, path) ?? '')),
    })
  }

  const hints: string[] = []
  if (changes.some(({ type, path }) => type === 'create' && path === AGENTS_PATH)) {
    const claude = await readIfExists(join(root, CLAUDE_PATH))
    if (claude !== null && !claude.includes(AGENTS_IMPORT)) {
      hints.push(
        `${CLAUDE_PATH} is yours and was kept. Add the line ${AGENTS_IMPORT} to it, so Claude Code reads the new ${AGENTS_PATH}`,
      )
    }
  }
  if (packageJson !== null) {
    const pinned = (name: string, at: string) => pins.some((pin) => pin[name]?.version === at)
    const next = updatePackageJson(packageJson, packages, pinned, origin)
    for (const { name, prefix, current, wanted } of next.kept) {
      warnings.push(`${PACKAGE_JSON}: kept ${name} ${prefix}${current}, kivo uses ${wanted}`)
    }
    if (!origin && packages.missing.length > 0) {
      for (const dev of [false, true]) {
        const specs = packages.missing.filter(([, pin]) => pin.dev === dev)
        const names = specs.map(([name, pin]) => `${name}@${pin.version}`)
        const hint = await installHint(root, names, dev)
        if (hint) hints.push(hint)
      }
    }
    if (next.contents !== packageJson) {
      const contents = await format(PACKAGE_JSON, next.contents)
      write(replace(PACKAGE_JSON, packageJson, contents))
      hints.push(`install: ${await detectPackageManager(root)} install`)
    }
    if (starter?.[PACKAGE_JSON] !== undefined && searched) {
      starter[PACKAGE_JSON] = hashContents(own.starter[PACKAGE_JSON] ?? '')
    }
  }

  const next: Manifest = { ...manifest, files, ...(starter ? { starter } : {}) }
  // Conflicts last, next to the prompt.
  const rank = (change: PlannedChange) => (change.type === 'conflict' ? 1 : 0)
  changes.sort((a, b) => rank(a) - rank(b) || (a.path < b.path ? -1 : 1))
  const stale =
    writes.length > 0 ||
    manifest.kivo !== version ||
    JSON.stringify(next) !== JSON.stringify(manifest)
  if (!stale)
    return { changes, message: `already up to date with kivo ${version}`, hints, warnings }
  if (!options.dryRun) {
    if (!options.allowDirty) await assertCleanGit(root, io)
    const applied = await applyPlan(root, next, writes, io, { recorded: true })
    if (applied !== writes) return { changes: applied, message: '', hints: [], warnings }
    if (!options.allowDirty) hints.push('undo: git stash -u')
  }
  return { changes, message: summary(changes, version, options.dryRun), hints, warnings }
}

// An older release may not know a capability a newer one added.
function tryRender(render: RenderProject, options: Parameters<RenderProject>[0]) {
  try {
    return render(options)
  } catch {
    return null
  }
}

function summary(changes: PlannedChange[], version: string, dryRun: boolean): string {
  const count = (...types: Array<PlannedChange['type']>) =>
    changes.filter((change) => types.includes(change.type)).length
  const counts = [
    `${count('create', 'update', 'merge', 'delete')} updated`,
    `${count('keep')} kept as you edited them`,
    `${count('conflict')} with conflicts`,
  ]
  return `${dryRun ? 'would update' : 'updated'} to kivo ${version}: ${counts.join(', ')}`
}

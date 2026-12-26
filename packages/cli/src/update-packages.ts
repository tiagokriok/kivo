import type { Pin, ProjectRender } from './project-files.js'
import { isNewer } from './version.js'

const SECTIONS = ['dependencies', 'devDependencies'] as const

type Section = (typeof SECTIONS)[number]
type Entries = Record<string, string>
type PackageJson = Partial<Record<Section | 'scripts', Entries>> & Record<string, unknown>

type Outdated = { name: string; section: Section; prefix: string; current: string; wanted: string }

export type PackagesPlan = {
  outdated: Outdated[]
  missing: Array<[name: string, pin: Pin]>
  scripts: Array<[name: string, command: string]>
}

// Anything else (a range, a tag, a workspace or git address) is a choice Kivo leaves alone.
const PINNED = /^([\^~]?)(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/

const parse = (raw: string) => JSON.parse(raw) as PackageJson

const scriptsOf = (render: ProjectRender): Entries =>
  parse(render.starter['package.json'] ?? '{}').scripts ?? {}

export function comparePackages(raw: string, render: ProjectRender): PackagesPlan {
  const pkg = parse(raw)
  const outdated: Outdated[] = []
  const missing: PackagesPlan['missing'] = []
  for (const [name, pin] of Object.entries(render.packages)) {
    const section = SECTIONS.find((candidate) => pkg[candidate]?.[name] !== undefined)
    if (!section) {
      missing.push([name, pin])
      continue
    }
    const [, prefix, current] = PINNED.exec(pkg[section]?.[name] ?? '') ?? []
    if (prefix === undefined || current === undefined) continue
    if (isNewer(pin.version, current)) {
      outdated.push({ name, section, prefix, current, wanted: pin.version })
    }
  }
  const scripts = Object.entries(scriptsOf(render)).filter(
    ([name, command]) => pkg.scripts?.[name] !== command,
  )
  return { outdated, missing, scripts }
}

const indentOf = (raw: string) => /^[\t ]+(?=")/m.exec(raw)?.[0] ?? '  '

// `pinned` says whether some release of Kivo pinned that version, so nobody chose it by hand.
// `original` is the release the project was created or last updated with.
export function updatePackageJson(
  raw: string,
  plan: PackagesPlan,
  pinned: (name: string, version: string) => boolean,
  original: ProjectRender | undefined,
): { contents: string; kept: Outdated[] } {
  const pkg = parse(raw)
  const before = JSON.stringify(pkg)
  const kept: Outdated[] = []
  for (const item of plan.outdated) {
    if (!pinned(item.name, item.current)) {
      kept.push(item)
      continue
    }
    const entries = pkg[item.section]
    if (entries) entries[item.name] = `${item.prefix}${item.wanted}`
  }
  if (original) {
    for (const [name, { version, dev }] of plan.missing) {
      if (name in original.packages) continue
      const section = dev ? 'devDependencies' : 'dependencies'
      const entries = { ...pkg[section], [name]: version }
      pkg[section] = Object.fromEntries(
        Object.entries(entries).sort(([a], [b]) => (a < b ? -1 : 1)),
      )
    }
    const originalScripts = scriptsOf(original)
    for (const [name, command] of plan.scripts) {
      if (pkg.scripts?.[name] === originalScripts[name]) {
        pkg.scripts = { ...pkg.scripts, [name]: command }
      }
    }
  }
  if (JSON.stringify(pkg) === before) return { contents: raw, kept }
  const end = raw.endsWith('\n') ? '\n' : ''
  return { contents: `${JSON.stringify(pkg, null, indentOf(raw))}${end}`, kept }
}

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { z } from 'zod'
import type { Exec } from './io.js'
import type { ProjectRender, RenderProjectOptions } from './project-files.js'

export type RenderProject = (options: RenderProjectOptions) => ProjectRender

export type Releases = {
  // Throws when the list cannot be read.
  list(): Promise<string[]>
  // Null when that release cannot render a project.
  load(version: string): Promise<RenderProject | null>
  close(): Promise<void>
}

const PACKAGE = '@kivojs/cli'
const versionsSchema = z.union([z.array(z.string()), z.string().transform((one) => [one])])

export function npmReleases(exec: Exec): Releases {
  const dirs: string[] = []
  return {
    async list() {
      const cwd = tmpdir()
      const result = await exec('npm', ['view', PACKAGE, 'versions', '--json'], {
        cwd,
        quiet: true,
      })
      if (result.code !== 0) throw new Error(`npm view exited with ${result.code}`)
      return versionsSchema.parse(JSON.parse(result.stdout))
    },
    async load(version) {
      const dir = await mkdtemp(join(tmpdir(), 'kivo-release-'))
      dirs.push(dir)
      const flags = ['--prefix', dir, '--ignore-scripts', '--no-audit', '--no-fund']
      const result = await exec('npm', ['install', ...flags, `${PACKAGE}@${version}`], {
        cwd: dir,
        quiet: true,
      })
      if (result.code !== 0) return null
      const entry = join(dir, 'node_modules', PACKAGE, 'dist/index.js')
      const release: { renderProject?: RenderProject } = await import(pathToFileURL(entry).href)
      return release.renderProject ?? null
    },
    async close() {
      await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })))
    },
  }
}

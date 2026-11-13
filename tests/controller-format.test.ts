import { execFile } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import type { Manifest } from '../packages/cli/src/manifest.js'
import { addController, addModule, renderManifestFiles } from '../packages/cli/src/render.js'
import { useTempDirs } from './helpers/temp-dir.js'

const run = promisify(execFile)
const makeTempDir = useTempDirs()
const biome = join(import.meta.dirname, '../node_modules/.bin/biome')

const biomeConfig = {
  formatter: { indentStyle: 'space', indentWidth: 2, lineWidth: 100 },
  javascript: { formatter: { quoteStyle: 'single', semicolons: 'asNeeded' } },
}

const names = [
  'users',
  'user-profiles',
  'user-profile-settings',
  'a'.repeat(40),
  `${'a'.repeat(20)}-${'b'.repeat(20)}`,
]

function manifestWith(name: string): Manifest {
  const base: Manifest = {
    version: 1,
    runtime: 'cloudflare-workers',
    validation: 'zod',
    modules: {},
    capabilities: {},
    files: {},
    jobs: [],
    schedules: [],
    listeners: [],
    httpClients: [],
    websockets: [],
    mcpTools: [],
  }
  return addController(addModule(base, name), name)
}

describe('controller templates', () => {
  it.each(names)('are byte-identical to biome format: %s', async (name) => {
    const dir = await makeTempDir()
    await writeFile(join(dir, 'biome.json'), JSON.stringify(biomeConfig))
    const files = renderManifestFiles(manifestWith(name))
    for (const [path, contents] of Object.entries(files)) {
      if (!path.includes(`/${name}/`)) continue
      const file = join(dir, path.replaceAll('/', '_'))
      await writeFile(file, contents)
      await expect(run(biome, ['format', '--config-path', dir, file])).resolves.toBeDefined()
    }
  })
})

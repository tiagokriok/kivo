import { execFile } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import type { Manifest } from '../packages/cli/src/manifest.js'
import { addModule, renderRegistry } from '../packages/cli/src/render.js'
import { useTempDirs } from './helpers/temp-dir.js'

const run = promisify(execFile)
const makeTempDir = useTempDirs()
const biome = join(import.meta.dirname, '../node_modules/.bin/biome')

const biomeConfig = {
  formatter: { indentStyle: 'space', indentWidth: 2, lineWidth: 100 },
  javascript: { formatter: { quoteStyle: 'single', semicolons: 'asNeeded' } },
}

const long = (letter: string, size: number) => letter.repeat(size)

const cases: Record<string, string[]> = {
  none: [],
  one: ['users'],
  'two fitting on one line': ['a', 'b'],
  'two breaking': ['users', 'posts'],
  three: ['a', 'b', 'c'],
  four: ['a', 'b', 'c', 'd'],
  'one long': [long('a', 48)],
  'one very long': [`${long('a', 40)}-${long('b', 40)}`],
  'two with a long second': [long('a', 29), long('b', 37)],
  'two long': [long('a', 17), long('b', 17)],
  'three with a long one': ['a', long('b', 60), 'c'],
}

function manifestWith(names: string[]): Manifest {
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
  return names.reduce(addModule, base)
}

describe('registry template', () => {
  it.each(Object.entries(cases))('is byte-identical to biome format: %s', async (_label, names) => {
    const dir = await makeTempDir()
    await writeFile(join(dir, 'biome.json'), JSON.stringify(biomeConfig))
    const file = join(dir, 'registry.ts')
    const rendered = renderRegistry(manifestWith(names))
    await writeFile(file, rendered)

    await expect(run(biome, ['format', '--config-path', dir, file])).resolves.toBeDefined()
  })

  it('keeps a single chained expression', () => {
    const registry = renderRegistry(manifestWith(['users', 'posts']))

    expect(registry).toContain(
      "new Hono<AppEnv>()\n  .route('/users', createUsersModule())\n  .route('/posts', createPostsModule())\n",
    )
  })
})

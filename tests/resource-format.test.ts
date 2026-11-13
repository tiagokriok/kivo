import { execFile } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import type { Manifest } from '../packages/cli/src/manifest.js'
import { addResource, renderManifestFiles } from '../packages/cli/src/render.js'
import { useTempDirs } from './helpers/temp-dir.js'

const run = promisify(execFile)
const makeTempDir = useTempDirs()
const biome = join(import.meta.dirname, '../node_modules/.bin/biome')

const biomeConfig = {
  formatter: { indentStyle: 'space', indentWidth: 2, lineWidth: 100 },
  javascript: { formatter: { quoteStyle: 'single', semicolons: 'asNeeded' } },
  linter: { enabled: true, rules: { preset: 'recommended' } },
  assist: { actions: { source: { organizeImports: 'on' } } },
}

const long = (letter: string, size: number) => letter.repeat(size)

const cases: [string, string][] = [
  ['products', 'Product'],
  ['order-items', 'OrderItem'],
  ['a', 'A'],
  [long('a', 40), long('a', 1).toUpperCase() + long('a', 39)],
  [`${long('a', 20)}-${long('b', 19)}`, `A${long('a', 19)}B${long('b', 18)}`],
  ['products', `P${long('r', 39)}`],
  ['x', `P${long('r', 39)}`],
  [`p${long('r', 39)}`, 'Item'],
]

function manifestWith(
  name: string,
  entity: string,
  validation: 'zod' | 'none',
  tests: boolean,
  crud = false,
  adapter: 'memory' | 'db' = 'memory',
) {
  const base: Manifest = {
    version: 1,
    runtime: 'cloudflare-workers',
    validation,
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
  const resource = addResource(base, name, {
    entity,
    validation,
    tests,
    crud,
    adapter,
    protected: false,
  })
  const entry = resource.modules[name] as Manifest['modules'][string]
  const port = entry.ports[0] as string
  return {
    ...resource,
    modules: {
      ...resource.modules,
      [name]: { ...entry, adapters: [...entry.adapters, { name: 'd1-extra', port }] },
    },
  }
}

describe('resource templates', () => {
  for (const [validation, crud, adapter] of [
    ['zod', false, 'memory'],
    ['none', false, 'memory'],
    ['zod', true, 'memory'],
    ['none', true, 'memory'],
    ['zod', false, 'db'],
    ['zod', true, 'db'],
  ] as const) {
    it.each(cases)(
      `pass biome check (${validation}, crud ${crud}, ${adapter}): %s / %s`,
      async (name, entity) => {
        const dir = await makeTempDir()
        await writeFile(join(dir, 'biome.json'), JSON.stringify(biomeConfig))
        const files = renderManifestFiles(
          manifestWith(name, entity, validation, true, crud, adapter),
        )
        for (const [path, contents] of Object.entries(files)) {
          if (!path.startsWith(`src/modules/${name}/`)) continue
          const file = join(dir, path)
          await mkdir(dirname(file), { recursive: true })
          await writeFile(file, contents)
          await expect(
            run(biome, ['check', '--config-path', dir, file]),
            path,
          ).resolves.toBeDefined()
        }
      },
    )
  }

  it('contain no comments, node:, process or Buffer', () => {
    const files = renderManifestFiles(manifestWith('products', 'Product', 'zod', true, true))
    for (const [path, contents] of Object.entries(files)) {
      expect(contents, path).not.toMatch(/node:|\bprocess\b|\bBuffer\b|\/\/|\/\*/)
    }
  })
})

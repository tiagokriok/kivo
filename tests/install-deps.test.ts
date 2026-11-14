import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { installDeps } from './helpers/install-deps.js'
import { useTempDirs } from './helpers/temp-dir.js'

const tempDir = useTempDirs()

async function app(root: string, name: string, pkg: string) {
  const dir = join(root, name)
  await mkdir(dir)
  await writeFile(join(dir, 'package.json'), pkg)
  return dir
}

describe('installDeps', () => {
  it('installs once per package.json and copies node_modules and the lockfile on a hit', async () => {
    const root = await tempDir()
    const cache = join(root, 'cache')
    const installs: string[] = []
    const install = async (dir: string) => {
      installs.push(dir)
      if (existsSync(join(dir, 'node_modules'))) return
      await mkdir(join(dir, 'node_modules', 'dep'), { recursive: true })
      await writeFile(join(dir, 'node_modules', 'dep', 'index.js'), dir)
      await writeFile(join(dir, 'package-lock.json'), '{}')
    }
    const first = await app(root, 'a', '{"name":"x"}')
    const second = await app(root, 'b', '{"name":"x"}')

    await installDeps(first, { cache, install })
    await installDeps(second, { cache, install })

    expect(installs).toEqual([first, second])
    expect(await readFile(join(second, 'node_modules', 'dep', 'index.js'), 'utf8')).toBe(first)
    expect(await readFile(join(second, 'package-lock.json'), 'utf8')).toBe('{}')
  })

  it('does not share node_modules across different package.json files', async () => {
    const root = await tempDir()
    const cache = join(root, 'cache')
    const install = async (dir: string) => {
      await mkdir(join(dir, 'node_modules'), { recursive: true })
      await writeFile(join(dir, 'node_modules', 'marker'), dir)
    }
    const first = await app(root, 'a', '{"name":"x"}')
    const second = await app(root, 'b', '{"name":"y"}')

    await installDeps(first, { cache, install })
    await installDeps(second, { cache, install })

    expect(await readFile(join(second, 'node_modules', 'marker'), 'utf8')).toBe(second)
  })

  it('keeps the cache untouched when a copy is modified', async () => {
    const root = await tempDir()
    const cache = join(root, 'cache')
    const install = async (dir: string) => {
      await mkdir(join(dir, 'node_modules'), { recursive: true })
      await writeFile(join(dir, 'node_modules', 'marker'), 'original')
    }
    const first = await app(root, 'a', '{"name":"x"}')
    const second = await app(root, 'b', '{"name":"x"}')
    const third = await app(root, 'c', '{"name":"x"}')

    await installDeps(first, { cache, install })
    await installDeps(second, { cache, install: async () => {} })
    await writeFile(join(second, 'node_modules', 'marker'), 'changed')
    await installDeps(third, { cache, install: async () => {} })

    expect(await readFile(join(third, 'node_modules', 'marker'), 'utf8')).toBe('original')
  })
})

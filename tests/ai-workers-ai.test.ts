import { execFile } from 'node:child_process'
import { access, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { capabilities } from '../packages/cli/src/capabilities.js'
import type { Manifest } from '../packages/cli/src/manifest.js'
import { renderManifestFiles } from '../packages/cli/src/render.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const run = promisify(execFile)
const makeTempDir = useTempDirs()
const biome = join(import.meta.dirname, '../node_modules/.bin/biome')

const PORT = 'src/shared/ports/language-model.port.ts'
const ADAPTER = 'src/shared/adapters/workers-ai-language-model.adapter.ts'
const ADAPTER_TEST = 'src/shared/adapters/workers-ai-language-model.adapter.test.ts'
const ANTHROPIC_ADAPTER = 'src/shared/adapters/anthropic-language-model.adapter.ts'
const CLIENT = 'src/shared/ai/client.ts'
const SSE = 'src/shared/ai/sse.ts'
const FAKE = 'src/shared/ai/fake-model.ts'
const CONFIG = 'src/config.ts'

async function makeProject(...flags: string[]) {
  const cwd = await makeTempDir()
  await runCli(['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', ...flags], {
    cwd,
  })
  return join(cwd, 'my-api')
}

const kivo = (root: string, ...args: string[]) => runCli(['kivo', ...args], { cwd: root })
const read = (root: string, path: string) => readFile(join(root, path), 'utf8')
const manifestOf = async (root: string) => JSON.parse(await read(root, '.kivo/manifest.json'))
const exists = (root: string, path: string) =>
  access(join(root, path)).then(
    () => true,
    () => false,
  )

async function withWorkersAi(...flags: string[]) {
  const root = await makeProject(...flags)
  await kivo(root, 'add', 'config', '--provider', 'zod')
  const added = await kivo(root, 'add', 'ai', '--provider', 'workers-ai')
  expect(added.code, added.stderr).toBe(0)
  return root
}

describe('ai workers-ai provider', () => {
  it('registers for workers only, requires config, adds no sdk', () => {
    const workersAi = capabilities.ai?.providers['workers-ai']

    expect(workersAi?.runtimes).toEqual(['cloudflare-workers'])
    expect(workersAi?.requires?.capabilities).toEqual(['config'])
    expect(workersAi?.runtimeAlternative).toEqual({ node: 'anthropic' })
    expect(workersAi?.dependencies.some((dep) => dep.startsWith('@anthropic-ai/sdk'))).toBe(false)
  })

  it('exits 2 without config', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'add', 'ai', '--provider', 'workers-ai')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('ai requires config. Run: kivo add config --provider zod')
  })

  it('is refused on node', async () => {
    const root = await makeProject('--runtime', 'node')
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'ai', '--provider', 'workers-ai')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('provider "workers-ai" for ai is not supported on runtime node')
  })

  it('adds port, adapter, client and helpers without the anthropic adapter', async () => {
    const root = await withWorkersAi()

    expect((await manifestOf(root)).capabilities.ai).toEqual({ provider: 'workers-ai' })
    for (const path of [PORT, ADAPTER, ADAPTER_TEST, CLIENT, SSE, FAKE]) {
      expect(await exists(root, path), path).toBe(true)
    }
    expect(await exists(root, ANTHROPIC_ADAPTER)).toBe(false)
  })

  it('hints the required ai binding and the local dev caveat', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'ai', '--provider', 'workers-ai')

    expect(result.stdout).toContain('"ai"')
    expect(result.stdout).toContain('"binding": "AI"')
    expect(result.stdout).toContain('getLanguageModel')
    expect(result.stdout).toContain('wrangler dev')
  })

  it('is a no-op on rerun', async () => {
    const root = await withWorkersAi()

    const result = await kivo(root, 'add', 'ai', '--provider', 'workers-ai')

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).not.toMatch(/^(create|update|delete) /m)
  })

  it('swaps anthropic to workers-ai and back through the plan', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')
    await kivo(root, 'add', 'ai', '--provider', 'anthropic')

    const toWorkersAi = await kivo(root, 'add', 'ai', '--provider', 'workers-ai')

    expect(toWorkersAi.code, toWorkersAi.stderr).toBe(0)
    expect(toWorkersAi.stdout).toContain('swapped ai from anthropic to workers-ai')
    expect(toWorkersAi.stdout).toContain('defaults differ per provider')
    expect(await exists(root, ANTHROPIC_ADAPTER)).toBe(false)
    expect(await exists(root, ADAPTER)).toBe(true)

    const toAnthropic = await kivo(root, 'add', 'ai', '--provider', 'anthropic')

    expect(toAnthropic.code, toAnthropic.stderr).toBe(0)
    expect(toAnthropic.stdout).toContain('defaults differ per provider')
    expect(await exists(root, ANTHROPIC_ADAPTER)).toBe(true)
    expect(await exists(root, ADAPTER)).toBe(false)
  })

  it('refuses to swap over an edited adapter and keeps it', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')
    await kivo(root, 'add', 'ai', '--provider', 'anthropic')
    const edited = `${await read(root, ANTHROPIC_ADAPTER)}export const mine = 1\n`
    await writeFile(join(root, ANTHROPIC_ADAPTER), edited)

    const result = await kivo(root, 'add', 'ai', '--provider', 'workers-ai')

    expect(result.code).toBe(3)
    expect(result.stdout).toContain(`conflict ${ANTHROPIC_ADAPTER}`)
    expect(await read(root, ANTHROPIC_ADAPTER)).toBe(edited)
    expect((await manifestOf(root)).capabilities.ai).toEqual({ provider: 'anthropic' })
  })

  it('set runtime node warns and suggests anthropic', async () => {
    const root = await withWorkersAi()

    const result = await kivo(root, 'set', 'runtime', 'node')

    expect(result.code, result.stderr).toBe(0)
    expect(result.stderr).toContain(
      'warning: ai provider "workers-ai" does not support node. Switch with: kivo add ai --provider anthropic',
    )
  })

  it('renders byte-identical to biome format', async () => {
    const dir = await makeTempDir()
    await writeFile(
      join(dir, 'biome.json'),
      JSON.stringify({
        formatter: { indentStyle: 'space', indentWidth: 2, lineWidth: 100 },
        javascript: { formatter: { quoteStyle: 'single', semicolons: 'asNeeded' } },
        linter: { enabled: false },
        assist: { actions: { source: { organizeImports: 'on' } } },
      }),
    )
    const manifest: Manifest = {
      version: 1,
      runtime: 'cloudflare-workers',
      validation: 'zod',
      modules: {},
      capabilities: { config: { provider: 'zod' }, ai: { provider: 'workers-ai' } },
      files: {},
      jobs: [],
      schedules: [],
      listeners: [],
      httpClients: [],
      websockets: [],
      mcpTools: [],
    }
    const files = renderManifestFiles(manifest)
    const targets: string[] = []
    for (const [index, path] of [
      PORT,
      ADAPTER,
      ADAPTER_TEST,
      CLIENT,
      SSE,
      FAKE,
      CONFIG,
    ].entries()) {
      const file = join(dir, `${index}.ts`)
      await writeFile(file, files[path] as string)
      targets.push(file)
    }

    await expect(run(biome, ['check', '--config-path', dir, ...targets])).resolves.toBeDefined()
  })
})

import { execFile } from 'node:child_process'
import { access, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { capabilities } from '../packages/cli/src/capabilities.js'
import type { Manifest } from '../packages/cli/src/manifest.js'
import { manifestSchema } from '../packages/cli/src/manifest.js'
import { renderManifestFiles } from '../packages/cli/src/render.js'
import { versions } from '../packages/cli/src/versions.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const run = promisify(execFile)
const makeTempDir = useTempDirs()
const biome = join(import.meta.dirname, '../node_modules/.bin/biome')

const PORT = 'src/shared/ports/mcp.port.ts'
const SERVER = 'src/shared/mcp/server.ts'
const SERVER_TEST = 'src/shared/mcp/server.test.ts'
const MIDDLEWARE = 'src/shared/middleware/mcp.middleware.ts'
const REGISTRY = 'src/mcp.generated.ts'
const MIDDLEWARE_REGISTRY = 'src/middleware.generated.ts'
const CONFIG = 'src/config.ts'
const PATHS = [PORT, SERVER, SERVER_TEST, MIDDLEWARE, REGISTRY]
const TOOL = 'src/mcp/greet.tool.ts'
const TOOL_TEST = 'src/mcp/greet.tool.test.ts'

const manifestFor = (
  runtime: Manifest['runtime'],
  mcpTools: { name: string }[] = [],
): Manifest => ({
  version: 1,
  runtime,
  validation: 'zod',
  modules: {},
  capabilities: { config: { provider: 'zod' }, mcp: { provider: 'hono' } },
  jobs: [],
  schedules: [],
  listeners: [],
  httpClients: [],
  websockets: [],
  mcpTools,
  files: {},
})

async function makeProject(...flags: string[]) {
  const cwd = await makeTempDir()
  await runCli(['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', ...flags], {
    cwd,
  })
  return join(cwd, 'my-api')
}

const kivo = (root: string, ...args: string[]) => runCli(['kivo', ...args], { cwd: root })
const exists = (root: string, path: string) =>
  access(join(root, path)).then(
    () => true,
    () => false,
  )
const readManifest = async (root: string) =>
  JSON.parse(await readFile(join(root, '.kivo/manifest.json'), 'utf8'))

const withMcp = async (...flags: string[]) => {
  const root = await makeProject(...flags)
  await kivo(root, 'add', 'config', '--provider', 'zod')
  await kivo(root, 'add', 'mcp', '--provider', 'hono')
  return root
}

const runtimes = [
  ['cloudflare-workers', []],
  ['node', ['--runtime', 'node']],
] as const

describe('mcp hono capability', () => {
  it('registers for both runtimes, requires config, pins the sdk and zod', () => {
    const provider = capabilities.mcp?.providers.hono

    expect(provider?.runtimes).toEqual(['cloudflare-workers', 'node'])
    expect(provider?.requires?.capabilities).toEqual(['config'])
    expect(provider?.dependencies).toEqual([
      `@modelcontextprotocol/sdk@${versions.modelContextProtocolSdk}`,
      `zod@${versions.zod}`,
    ])
  })

  it('defaults mcpTools to an empty list in the manifest', () => {
    const { mcpTools: _omitted, ...legacy } = manifestFor('node')

    expect(manifestSchema.parse(legacy).mcpTools).toEqual([])
  })

  it('exits 2 without config', async () => {
    const root = await makeProject('--runtime', 'node')

    const result = await kivo(root, 'add', 'mcp', '--provider', 'hono')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('mcp requires config. Run: kivo add config --provider zod')
  })

  it.each(runtimes)('adds port, server, middleware and registry on %s', async (_runtime, flags) => {
    const root = await makeProject(...flags)
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const added = await kivo(root, 'add', 'mcp', '--provider', 'hono')

    expect(added.code, added.stderr).toBe(0)
    for (const path of PATHS) expect(await exists(root, path), path).toBe(true)
    expect((await readManifest(root)).capabilities.mcp).toEqual({ provider: 'hono' })
    expect(added.stdout).toContain(`@modelcontextprotocol/sdk@${versions.modelContextProtocolSdk}`)
  })

  it('is a no-op on rerun', async () => {
    const root = await withMcp('--runtime', 'node')

    const result = await kivo(root, 'add', 'mcp', '--provider', 'hono')

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).not.toMatch(/^(create|update|delete) /m)
  })

  it('hints the path config and the generator', async () => {
    const root = await makeProject('--runtime', 'node')
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'mcp', '--provider', 'hono')

    expect(result.stdout).toContain('MCP_PATH')
    expect(result.stdout).toContain('g mcp-tool')
  })

  it('is order independent with other middleware capabilities', async () => {
    const mcpFirst = await makeProject('--runtime', 'node')
    await kivo(mcpFirst, 'add', 'config', '--provider', 'zod')
    await kivo(mcpFirst, 'add', 'mcp', '--provider', 'hono')
    await kivo(mcpFirst, 'g', 'mcp-tool', 'greet')
    await kivo(mcpFirst, 'add', 'rate-limit')
    const mcpLast = await makeProject('--runtime', 'node')
    await kivo(mcpLast, 'add', 'config', '--provider', 'zod')
    await kivo(mcpLast, 'add', 'rate-limit')
    await kivo(mcpLast, 'add', 'mcp', '--provider', 'hono')
    await kivo(mcpLast, 'g', 'mcp-tool', 'greet')

    for (const path of [MIDDLEWARE_REGISTRY, REGISTRY, CONFIG, MIDDLEWARE, TOOL]) {
      expect(await readFile(join(mcpFirst, path), 'utf8'), path).toBe(
        await readFile(join(mcpLast, path), 'utf8'),
      )
    }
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
    const paths: string[] = []
    for (const runtime of ['node', 'cloudflare-workers'] as const) {
      for (const tools of [[], [{ name: 'greet' }, { name: 'list-orders' }]]) {
        const files = renderManifestFiles(manifestFor(runtime, tools))
        const wanted = [...PATHS, CONFIG, MIDDLEWARE_REGISTRY]
        for (const [index, path] of wanted.entries()) {
          const file = join(dir, `${runtime}-${tools.length}-${index}.ts`)
          await writeFile(file, files[path] as string)
          paths.push(file)
        }
      }
    }

    await expect(run(biome, ['check', '--config-path', dir, ...paths])).resolves.toBeDefined()
  })
})

describe.each(runtimes)('generated config (%s)', (runtime) => {
  const loadConfig = async () => {
    const dir = await makeTempDir()
    await symlink(join(import.meta.dirname, '../node_modules'), join(dir, 'node_modules'))
    await mkdir(dirname(join(dir, CONFIG)), { recursive: true })
    await writeFile(join(dir, CONFIG), renderManifestFiles(manifestFor(runtime))[CONFIG] as string)
    const module = await import(join(dir, CONFIG))
    return module.getConfig as (env: Record<string, string>) => Record<string, unknown>
  }

  it('defaults the path and server info', async () => {
    const getConfig = await loadConfig()

    expect(getConfig({})).toMatchObject({ mcpPath: '/mcp' })
  })

  it('accepts a custom path and server info', async () => {
    const getConfig = await loadConfig()

    expect(
      getConfig({
        MCP_PATH: '/agents/mcp',
        MCP_SERVER_NAME: 'orders',
        MCP_SERVER_VERSION: '2.0.0',
      }),
    ).toMatchObject({ mcpPath: '/agents/mcp', mcpServerName: 'orders', mcpServerVersion: '2.0.0' })
  })

  it.each(['mcp', '/', '/mcp/', '//x'])('rejects the path %j', async (path) => {
    const getConfig = await loadConfig()

    expect(() => getConfig({ MCP_PATH: path })).toThrow(/MCP_PATH/)
  })
})

describe.each(runtimes)('kivo g mcp-tool (%s)', (_runtime, flags) => {
  const generate = (root: string, name = 'greet') => kivo(root, 'g', 'mcp-tool', name)

  it('without mcp exits 2 with a hint and writes nothing', async () => {
    const root = await makeProject(...flags)

    const result = await generate(root)

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('kivo add mcp --provider hono')
    expect((await readManifest(root)).mcpTools ?? []).toEqual([])
  })

  it('creates tool and test, updates the registry, records the tool', async () => {
    const root = await withMcp(...flags)

    const result = await generate(root)

    expect(result.code, result.stderr).toBe(0)
    for (const path of [TOOL, TOOL_TEST]) {
      expect(result.stdout).toContain(`create ${path}`)
      expect(await exists(root, path), path).toBe(true)
    }
    expect(result.stdout).toContain(`update ${REGISTRY}`)
    expect((await readManifest(root)).mcpTools).toEqual([{ name: 'greet' }])
  })

  it('rerun changes nothing and keeps an edited tool', async () => {
    const root = await withMcp(...flags)
    await generate(root)
    const edited = `${await readFile(join(root, TOOL), 'utf8')}\nexport const marker = 1\n`
    await writeFile(join(root, TOOL), edited)

    const rerun = await generate(root)

    expect(rerun.code, rerun.stderr).toBe(0)
    expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)
    expect(await readFile(join(root, TOOL), 'utf8')).toBe(edited)
    expect((await readManifest(root)).mcpTools).toEqual([{ name: 'greet' }])
  })

  it('rerun recreates tool files deleted from disk', async () => {
    const root = await withMcp(...flags)
    await generate(root)
    await rm(join(root, TOOL))
    await rm(join(root, TOOL_TEST))

    const rerun = await generate(root)

    expect(rerun.code, rerun.stderr).toBe(0)
    expect(rerun.stdout).toContain(`create ${TOOL}`)
    expect(await exists(root, TOOL)).toBe(true)
    expect(await exists(root, TOOL_TEST)).toBe(true)
  })

  it('--dry-run writes nothing', async () => {
    const root = await withMcp(...flags)

    const result = await kivo(root, 'g', 'mcp-tool', 'greet', '--dry-run')

    expect(result.code).toBe(0)
    expect(result.stdout).toContain(`create ${TOOL}`)
    expect(await exists(root, TOOL)).toBe(false)
    expect((await readManifest(root)).mcpTools ?? []).toEqual([])
  })

  it('records several tools in order', async () => {
    const root = await withMcp(...flags)
    await generate(root, 'greet')
    await generate(root, 'list-orders')

    expect((await readManifest(root)).mcpTools).toEqual([
      { name: 'greet' },
      { name: 'list-orders' },
    ])
    expect(await exists(root, 'src/mcp/list-orders.tool.ts')).toBe(true)
  })

  it.each([
    [['mcp-tool']],
    [['mcp-tool', 'Greet']],
    [['mcp-tool', 'a_b']],
    [['mcp-tool', 'a', 'b']],
    [['module', 'greet', '--base-url', 'https://x.test']],
  ])('rejects %j with exit 2', async (args) => {
    const root = await withMcp(...flags)

    const result = await kivo(root, 'g', ...args)

    expect(result.code).toBe(2)
    expect((await readManifest(root)).mcpTools ?? []).toEqual([])
  })

  it('rejects names that collide on the same identifier', async () => {
    const root = await withMcp(...flags)
    await generate(root, 'a-1')

    expect((await generate(root, 'a1')).code).toBe(2)
  })

  it('swapping the runtime re-renders managed files but keeps the tool', async () => {
    const root = await withMcp(...flags)
    await generate(root)
    const edited = `${await readFile(join(root, TOOL), 'utf8')}\nexport const marker = 1\n`
    await writeFile(join(root, TOOL), edited)
    const before = await readFile(join(root, MIDDLEWARE), 'utf8')

    const swapped = await kivo(
      root,
      'set',
      'runtime',
      flags.length === 0 ? 'node' : 'cloudflare-workers',
    )

    expect(swapped.code, swapped.stdout + swapped.stderr).toBe(0)
    expect(await readFile(join(root, MIDDLEWARE), 'utf8')).not.toBe(before)
    expect(await readFile(join(root, TOOL), 'utf8')).toBe(edited)
    expect((await readManifest(root)).mcpTools).toEqual([{ name: 'greet' }])
  })

  it('--json carries the changes', async () => {
    const root = await withMcp(...flags)

    const result = await kivo(root, 'g', 'mcp-tool', 'greet', '--json')

    expect(result.code).toBe(0)
    expect(result.json).toMatchObject({ ok: true, code: 0 })
  })
})

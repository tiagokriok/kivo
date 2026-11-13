import { execFile } from 'node:child_process'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import '../packages/cli/src/capabilities.js'
import type { Manifest } from '../packages/cli/src/manifest.js'
import { mcpToolFiles } from '../packages/cli/src/mcp-templates.js'
import { renderManifestFiles } from '../packages/cli/src/render.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const run = promisify(execFile)
const makeTempDir = useTempDirs()
const biome = join(import.meta.dirname, '../node_modules/.bin/biome')

const PORT = 'src/shared/ports/mcp.port.ts'
const SERVER = 'src/shared/mcp/server.ts'
const SERVER_TEST = 'src/shared/mcp/server.test.ts'
const TESTING = 'src/shared/mcp/testing.ts'
const MIDDLEWARE = 'src/shared/middleware/mcp.middleware.ts'
const MANAGED = [PORT, SERVER, SERVER_TEST, TESTING, MIDDLEWARE]
const TOOL_TEST = 'src/mcp/greet.tool.test.ts'

type Runtime = Manifest['runtime']

const runtimes = [
  ['cloudflare-workers', []],
  ['node', ['--runtime', 'node']],
] as const

const biomeConfig = JSON.stringify({
  formatter: { indentStyle: 'space', indentWidth: 2, lineWidth: 100 },
  javascript: { formatter: { quoteStyle: 'single', semicolons: 'asNeeded' } },
  linter: { enabled: false },
  assist: { actions: { source: { organizeImports: 'on' } } },
})

const renderAll = (manifest: Manifest) => ({
  ...renderManifestFiles(manifest),
  ...mcpToolFiles('greet'),
})

const manifestFor = (
  runtime: Runtime,
  options: { auth: string | null; openapi?: boolean },
): Manifest => ({
  version: 1,
  runtime,
  validation: 'zod',
  modules: {},
  capabilities: {
    config: { provider: 'zod' },
    mcp: { provider: 'hono' },
    ...(options.auth ? { auth: { provider: options.auth } } : {}),
    ...(options.openapi ? { openapi: { provider: 'zod-openapi' } } : {}),
  },
  jobs: [],
  schedules: [],
  listeners: [],
  httpClients: [],
  websockets: [],
  mcpTools: [{ name: 'greet' }],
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

async function install(root: string, steps: string[][]) {
  for (const args of steps) {
    const result = await kivo(root, 'add', ...args)
    expect(result.code, `${args.join(' ')}\n${result.stderr}`).toBe(0)
  }
  const tool = await kivo(root, 'g', 'mcp-tool', 'greet')
  expect(tool.code, tool.stderr).toBe(0)
}

async function snapshot(dir: string, prefix = ''): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.kivo') continue
    const rel = `${prefix}${entry.name}`
    if (entry.isDirectory()) Object.assign(out, await snapshot(dir, `${rel}/`))
    else out[rel] = await readFile(join(dir, rel), 'utf8')
  }
  return out
}

const config = ['config', '--provider', 'zod']
const mcp = ['mcp', '--provider', 'hono']
const clerk = ['auth', '--provider', 'clerk']
const openapi = ['openapi', '--provider', 'zod-openapi']

describe.each(runtimes)('mcp with auth (%s)', (runtime, flags) => {
  it.each(['clerk', 'workos', 'better-auth'])(
    'renders every file byte-identical to biome format with %s',
    async (provider) => {
      const dir = await makeTempDir()
      await writeFile(join(dir, 'biome.json'), biomeConfig)
      const files = renderAll(manifestFor(runtime, { auth: provider, openapi: true }))
      const written: string[] = []
      for (const path of [...MANAGED, TOOL_TEST, 'src/mcp.generated.ts']) {
        const target = join(dir, path)
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, files[path] as string)
        written.push(target)
      }

      await expect(run(biome, ['check', '--config-path', dir, ...written])).resolves.toBeDefined()
    },
  )

  it('yields the same files whichever of mcp, auth and openapi is installed first', async () => {
    const orders = [
      [config, mcp, clerk, openapi],
      [config, clerk, openapi, mcp],
      [config, openapi, mcp, clerk],
    ]
    const snapshots: Record<string, string>[] = []
    for (const steps of orders) {
      const root = await makeProject(...flags)
      await install(root, steps)
      snapshots.push(await snapshot(root))
    }

    expect(snapshots[1]).toEqual(snapshots[0])
    expect(snapshots[2]).toEqual(snapshots[0])
  })

  it('rewrites the managed mcp files when auth arrives and rerun changes nothing', async () => {
    const root = await makeProject(...flags)
    await install(root, [config, mcp])

    const added = await kivo(root, 'add', ...clerk)

    expect(added.code, added.stderr).toBe(0)
    for (const path of [PORT, SERVER, SERVER_TEST, TESTING, MIDDLEWARE]) {
      expect(added.stdout, path).toContain(`update ${path}`)
    }
    const rerun = await kivo(root, 'add', ...clerk)
    expect(rerun.code).toBe(0)
    expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)
  })

  it('leaves the mcp files untouched when openapi arrives', async () => {
    const root = await makeProject(...flags)
    await install(root, [config, clerk, mcp])
    const before = await snapshot(root)

    const added = await kivo(root, 'add', ...openapi)

    expect(added.code, added.stderr).toBe(0)
    const after = await snapshot(root)
    for (const path of [...MANAGED, TOOL_TEST]) expect(after[path], path).toBe(before[path])
  })

  it('conflicts on an edited mcp middleware when auth arrives and writes nothing', async () => {
    const root = await makeProject(...flags)
    await install(root, [config, mcp])
    await writeFile(
      join(root, MIDDLEWARE),
      `${await readFile(join(root, MIDDLEWARE), 'utf8')}\nexport const mine = 1\n`,
    )
    const before = await snapshot(root)

    const added = await kivo(root, 'add', ...clerk)

    expect(added.code).toBe(3)
    expect(added.stdout).toContain(`conflict ${MIDDLEWARE}`)
    expect(await snapshot(root)).toEqual(before)
  })

  it('hints the bearer requirement once auth is installed', async () => {
    const open = await makeProject(...flags)
    await kivo(open, 'add', ...config)
    const unguarded = await kivo(open, 'add', ...mcp)
    const guarded = await makeProject(...flags)
    await kivo(guarded, 'add', ...config)
    await kivo(guarded, 'add', ...clerk)

    const result = await kivo(guarded, 'add', ...mcp)

    expect(unguarded.stdout).toContain('kivo add auth')
    expect(result.stdout).not.toContain('kivo add auth')
    expect(result.stdout).toContain('bearer')
  })
})

import { execFile } from 'node:child_process'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import type { Manifest } from '../packages/cli/src/manifest.js'
import { renderManifestFiles } from '../packages/cli/src/render.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const run = promisify(execFile)
const makeTempDir = useTempDirs()
const biome = join(import.meta.dirname, '../node_modules/.bin/biome')

const WS_TRACING = 'src/shared/telemetry/websocket.ts'
const WS_TRACING_TEST = 'src/shared/telemetry/websocket.test.ts'
const AI_TRACING = 'src/shared/telemetry/ai.ts'
const AI_TRACING_TEST = 'src/shared/telemetry/ai.test.ts'
const MCP_TRACING = 'src/shared/telemetry/mcp.ts'
const MCP_TRACING_TEST = 'src/shared/telemetry/mcp.test.ts'

type Runtime = Manifest['runtime']
type Install = [string, string]

const biomeConfig = JSON.stringify({
  formatter: { indentStyle: 'space', indentWidth: 2, lineWidth: 100 },
  javascript: { formatter: { quoteStyle: 'single', semicolons: 'asNeeded' } },
  linter: { enabled: false },
  assist: { actions: { source: { organizeImports: 'on' } } },
})

type Stack = {
  name: string
  runtimes: Runtime[]
  installs: Install[]
  tracing: string[]
  extras?: Install[]
}

const stacks: Stack[] = [
  {
    name: 'websocket hono',
    runtimes: ['node', 'cloudflare-workers'],
    installs: [['websocket', 'hono']],
    tracing: [WS_TRACING, WS_TRACING_TEST],
  },
  {
    name: 'websocket hono with logger and auth',
    runtimes: ['node', 'cloudflare-workers'],
    installs: [['websocket', 'hono']],
    extras: [
      ['logger', 'console'],
      ['auth', 'clerk'],
    ],
    tracing: [WS_TRACING, WS_TRACING_TEST],
  },
  {
    name: 'websocket durable-objects',
    runtimes: ['cloudflare-workers'],
    installs: [['websocket', 'durable-objects']],
    tracing: [WS_TRACING, WS_TRACING_TEST],
  },
  {
    name: 'ai anthropic',
    runtimes: ['node', 'cloudflare-workers'],
    installs: [['ai', 'anthropic']],
    tracing: [AI_TRACING, AI_TRACING_TEST],
  },
  {
    name: 'ai anthropic with resilience',
    runtimes: ['node', 'cloudflare-workers'],
    installs: [['ai', 'anthropic']],
    extras: [['resilience', 'native']],
    tracing: [AI_TRACING, AI_TRACING_TEST],
  },
  {
    name: 'ai workers-ai',
    runtimes: ['cloudflare-workers'],
    installs: [['ai', 'workers-ai']],
    tracing: [AI_TRACING, AI_TRACING_TEST],
  },
  {
    name: 'mcp hono',
    runtimes: ['node', 'cloudflare-workers'],
    installs: [['mcp', 'hono']],
    tracing: [MCP_TRACING, MCP_TRACING_TEST],
  },
  {
    name: 'mcp hono with auth',
    runtimes: ['node', 'cloudflare-workers'],
    installs: [['mcp', 'hono']],
    extras: [['auth', 'clerk']],
    tracing: [MCP_TRACING, MCP_TRACING_TEST],
  },
]

const allTracing = [
  WS_TRACING,
  WS_TRACING_TEST,
  AI_TRACING,
  AI_TRACING_TEST,
  MCP_TRACING,
  MCP_TRACING_TEST,
]

const manifestFor = (runtime: Runtime, stack: Stack, traced: boolean): Manifest => ({
  version: 1,
  runtime,
  validation: 'zod',
  modules: {},
  capabilities: Object.fromEntries([
    ['config', { provider: 'zod' }],
    ...stack.installs.map(([name, provider]) => [name, { provider }]),
    ...(stack.extras ?? []).map(([name, provider]) => [name, { provider }]),
    ...(traced ? [['telemetry', { provider: 'otel' }]] : []),
  ]),
  jobs: [],
  schedules: [],
  listeners: [],
  httpClients: [],
  websockets: stack.installs.some(([name]) => name === 'websocket')
    ? [{ name: 'chat' }, { name: 'feed' }]
    : [],
  mcpTools: stack.installs.some(([name]) => name === 'mcp') ? [{ name: 'echo' }] : [],
  files: {},
})

async function makeProject(runtime: Runtime) {
  const cwd = await makeTempDir()
  await runCli(
    [
      'create-kivo',
      'my-api',
      '--yes',
      '--skip-install',
      '--skip-git',
      ...(runtime === 'node' ? ['--runtime', 'node'] : []),
    ],
    { cwd },
  )
  return join(cwd, 'my-api')
}

const kivo = (root: string, ...args: string[]) => runCli(['kivo', ...args], { cwd: root })

const IGNORED = new Set(['.git', 'node_modules', '.kivo'])

async function snapshot(dir: string, prefix = ''): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
    if (IGNORED.has(entry.name)) continue
    const rel = `${prefix}${entry.name}`
    if (entry.isDirectory()) Object.assign(out, await snapshot(dir, `${rel}/`))
    else out[rel] = await readFile(join(dir, rel), 'utf8')
  }
  return out
}

async function install(root: string, steps: Install[]) {
  for (const [name, provider] of steps) {
    const result = await kivo(root, 'add', name, '--provider', provider)
    expect(result.code, `${name}\n${result.stderr}`).toBe(0)
  }
}

const stackInstalls = (stack: Stack): Install[] => [
  ['config', 'zod'],
  ...(stack.extras ?? []),
  ...stack.installs,
]

describe.each(stacks)('telemetry spans for $name', (stack) => {
  describe.each(stack.runtimes)('%s', (runtime) => {
    it('renders the tracing files only with telemetry and no otel code without it', () => {
      const traced = renderManifestFiles(manifestFor(runtime, stack, true))
      const plain = renderManifestFiles(manifestFor(runtime, stack, false))

      expect(Object.keys(traced)).toEqual(expect.arrayContaining(stack.tracing))
      for (const path of allTracing.filter((candidate) => !stack.tracing.includes(candidate))) {
        expect(traced).not.toHaveProperty(path)
      }
      for (const path of allTracing) expect(plain).not.toHaveProperty(path)
      expect(
        Object.entries(plain)
          .filter(([, contents]) => /opentelemetry|\/telemetry\//.test(contents))
          .map(([path]) => path),
      ).toEqual([])
    })

    it('renders every file byte-identical to biome format', async () => {
      const dir = await makeTempDir()
      await writeFile(join(dir, 'biome.json'), biomeConfig)
      const written: string[] = []
      for (const [path, contents] of Object.entries(
        renderManifestFiles(manifestFor(runtime, stack, true)),
      )) {
        if (!path.endsWith('.ts')) continue
        const target = join(dir, path)
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, contents)
        written.push(target)
      }

      await expect(run(biome, ['check', '--config-path', dir, ...written])).resolves.toBeDefined()
    })

    it('yields the same files whichever side is installed first', async () => {
      const telemetryFirst = await makeProject(runtime)
      const telemetryLast = await makeProject(runtime)
      await install(telemetryFirst, [
        ['config', 'zod'],
        ['telemetry', 'otel'],
        ...stackInstalls(stack).slice(1),
      ])
      await install(telemetryLast, [...stackInstalls(stack), ['telemetry', 'otel']])

      const first = await snapshot(telemetryFirst)
      const last = await snapshot(telemetryLast)

      expect(first).toEqual(last)
      expect(Object.keys(first)).toEqual(expect.arrayContaining(stack.tracing))
      const manifests = await Promise.all(
        [telemetryFirst, telemetryLast].map(async (root) =>
          JSON.parse(await readFile(join(root, '.kivo/manifest.json'), 'utf8')),
        ),
      )
      expect(manifests[0].files).toEqual(manifests[1].files)
    })

    it('adds the tracing files when telemetry arrives and reinstalling changes nothing', async () => {
      const root = await makeProject(runtime)
      await install(root, stackInstalls(stack))

      const added = await kivo(root, 'add', 'telemetry', '--provider', 'otel')

      expect(added.code, added.stderr).toBe(0)
      for (const path of stack.tracing) expect(added.stdout).toContain(`create ${path}`)
      const rerun = await kivo(root, 'add', 'telemetry', '--provider', 'otel')
      expect(rerun.code).toBe(0)
      expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)
    })
  })
})

describe('tracing needs AsyncLocalStorage on workers', () => {
  it.each([
    ['websocket', 'hono'],
    ['ai', 'anthropic'],
    ['mcp', 'hono'],
  ] as const)(
    'hints the compatibility flag when %s is the only traced capability',
    async (name, provider) => {
      const root = await makeProject('cloudflare-workers')
      await install(root, [
        ['config', 'zod'],
        ['telemetry', 'otel'],
      ])

      const added = await kivo(root, 'add', name, '--provider', provider)

      expect(added.code, added.stderr).toBe(0)
      expect(added.stdout).toContain('nodejs_als')
    },
  )
})

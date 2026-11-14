import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { capabilities } from '../packages/cli/src/capabilities.js'
import { versions } from '../packages/cli/src/versions.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const makeTempDir = useTempDirs()

async function makeProject(runtime: 'cloudflare-workers' | 'node' = 'cloudflare-workers') {
  const cwd = await makeTempDir()
  await runCli(
    ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', '--runtime', runtime],
    { cwd },
  )
  return join(cwd, 'my-api')
}

const kivo = (root: string, ...args: string[]) => runCli(['kivo', ...args], { cwd: root })
const read = (root: string, path: string) => readFile(join(root, path), 'utf8')
const manifestOf = async (root: string) => JSON.parse(await read(root, '.kivo/manifest.json'))
const jsonOf = (result: { json?: unknown }) =>
  result.json as {
    code: number
    changes: { type: string; path: string }[]
    hints?: string[]
    warnings?: string[]
  }

async function snapshot(root: string, paths: string[]) {
  return Object.fromEntries(
    await Promise.all(
      paths.map(async (path) => [
        path,
        existsSync(join(root, path)) ? await read(root, path) : null,
      ]),
    ),
  )
}

const files = [
  '.kivo/manifest.json',
  'package.json',
  'tsconfig.json',
  'biome.json',
  '.gitignore',
  'src/env.ts',
  'src/index.ts',
  'wrangler.jsonc',
  'worker-configuration.d.ts',
]

const installed = [
  ['config', 'zod'],
  ['cors', 'hono'],
  ['logger', 'console'],
  ['rate-limit', 'memory'],
] as const

async function addAll(root: string) {
  for (const [name, provider] of installed) {
    const added = await kivo(root, 'add', name, '--provider', provider)
    expect(added.code, added.stderr).toBe(0)
  }
}

describe('set runtime', () => {
  it('switches workers to node: edge files, manifest, wrangler deleted', async () => {
    const root = await makeProject()
    const nodeRoot = await makeProject('node')

    const result = await kivo(root, 'set', 'runtime', 'node')

    expect(result.code, result.stderr).toBe(0)
    const manifest = await manifestOf(root)
    expect(manifest.runtime).toBe('node')
    expect(await read(root, 'src/env.ts')).toBe(await read(nodeRoot, 'src/env.ts'))
    expect(await read(root, 'src/index.ts')).toBe(await read(nodeRoot, 'src/index.ts'))
    expect(existsSync(join(root, 'wrangler.jsonc'))).toBe(false)
    expect(manifest.files['src/env.ts']).toBeDefined()
    expect(manifest.files['wrangler.jsonc']).toBeUndefined()
  })

  it('switches node to workers and creates wrangler.jsonc', async () => {
    const root = await makeProject('node')
    const workersRoot = await makeProject()

    const result = await kivo(root, 'set', 'runtime', 'cloudflare-workers')

    expect(result.code, result.stderr).toBe(0)
    expect((await manifestOf(root)).runtime).toBe('cloudflare-workers')
    expect(await read(root, 'src/env.ts')).toBe(await read(workersRoot, 'src/env.ts'))
    expect(await read(root, 'src/index.ts')).toBe(await read(workersRoot, 'src/index.ts'))
    expect(JSON.parse(await read(root, 'wrangler.jsonc')).name).toBe('my-api')
  })

  it('never writes unmanaged starter files', async () => {
    const root = await makeProject()
    const unmanaged = ['package.json', 'tsconfig.json', 'biome.json', '.gitignore']
    const before = await snapshot(root, unmanaged)

    await kivo(root, 'set', 'runtime', 'node')

    expect(await snapshot(root, unmanaged)).toEqual(before)
  })

  it('is a no-op for the same runtime', async () => {
    const root = await makeProject()
    const before = await snapshot(root, files)

    const result = await kivo(root, 'set', 'runtime', 'cloudflare-workers')

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('already')
    expect(await snapshot(root, files)).toEqual(before)
  })

  it('exits 2 for invalid or missing values and invalid flags', async () => {
    const root = await makeProject()

    expect((await kivo(root, 'set', 'runtime', 'deno')).code).toBe(2)
    expect((await kivo(root, 'set', 'runtime')).code).toBe(2)
    expect((await kivo(root, 'set', 'runtime', 'node', '--verify')).code).toBe(2)
    expect((await kivo(root, 'set', 'runtime', 'node', '--provider', 'x')).code).toBe(2)
    expect((await manifestOf(root)).runtime).toBe('cloudflare-workers')
  })

  it('--dry-run prints the plan and writes nothing', async () => {
    const root = await makeProject()
    const before = await snapshot(root, files)

    const result = await kivo(root, 'set', 'runtime', 'node', '--dry-run')

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('update src/env.ts')
    expect(result.stdout).toContain('delete wrangler.jsonc')
    expect(await snapshot(root, files)).toEqual(before)
  })

  it('edited managed file conflicts with exit 3 and writes nothing', async () => {
    const root = await makeProject()
    await writeFile(join(root, 'src/index.ts'), 'export { app as default } from "./app"\n')
    const before = await snapshot(root, files)

    const result = await kivo(root, 'set', 'runtime', 'node')

    expect(result.code).toBe(3)
    expect(result.stdout).toContain('conflict src/index.ts')
    expect(await snapshot(root, files)).toEqual(before)
  })

  it('edited wrangler.jsonc conflicts and --force --yes overwrites', async () => {
    const root = await makeProject()
    await writeFile(join(root, 'wrangler.jsonc'), '{ "name": "mine" }\n')

    expect((await kivo(root, 'set', 'runtime', 'node')).code).toBe(3)
    expect(existsSync(join(root, 'wrangler.jsonc'))).toBe(true)

    const forced = await kivo(root, 'set', 'runtime', 'node', '--force', '--yes')
    expect(forced.code, forced.stderr).toBe(0)
    expect(existsSync(join(root, 'wrangler.jsonc'))).toBe(false)
    expect((await manifestOf(root)).runtime).toBe('node')
  })

  it('--json prints changes and hints', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'set', 'runtime', 'node', '--json')

    expect(result.code).toBe(0)
    expect(result.stderr).toBe('')
    const body = jsonOf(result)
    expect(body.changes.map(({ type, path }) => `${type} ${path}`).sort()).toEqual([
      'delete src/handlers.generated.ts',
      'delete wrangler.jsonc',
      'update src/env.ts',
      'update src/index.ts',
    ])
    expect(body.hints?.join('\n')).toMatch(
      /@hono\/node-server[\s\S]*tsx[\s\S]*dev[\s\S]*tsconfig[\s\S]*biome\.json[\s\S]*\.gitignore/,
    )
  })

  it('hints node setup when switching to node', async () => {
    const root = await makeProject()
    await writeFile(join(root, 'package.json'), JSON.stringify({ packageManager: 'pnpm@10.0.0' }))

    const result = await kivo(root, 'set', 'runtime', 'node')

    expect(result.stdout).toContain(
      `install: pnpm add @hono/node-server@${versions.honoNodeServer}`,
    )
    expect(result.stdout).toContain(
      `pnpm add -D @types/node@${versions.nodeTypes} esbuild@${versions.esbuild} tsx@${versions.tsx}`,
    )
    expect(result.stdout).toContain('tsx watch src/index.ts')
    expect(result.stdout).toContain('worker-configuration.d.ts')
  })

  it('hints removal of workers dependencies', async () => {
    const root = await makeProject()
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({
        packageManager: 'pnpm@10.0.0',
        devDependencies: { wrangler: '1', '@cloudflare/workers-types': '1' },
      }),
    )

    const result = await kivo(root, 'set', 'runtime', 'node')

    expect(result.stdout).toContain('remove: pnpm remove wrangler @cloudflare/workers-types')
  })

  it('hints workers setup when switching to workers', async () => {
    const root = await makeProject('node')

    const result = await kivo(root, 'set', 'runtime', 'cloudflare-workers')

    expect(result.stdout).toContain(
      `wrangler@${versions.wrangler} @cloudflare/workers-types@${versions.workersTypes}`,
    )
    expect(result.stdout).toContain(
      'after updating scripts and installing, run: npm run cf-typegen',
    )
    expect(result.stdout).toContain('@cloudflare/workers-types')
    expect(result.stdout).toContain('@hono/node-server')
    expect(result.stdout).toContain('wrangler dev')
    expect(result.stdout).toContain('cf-typegen')
  })

  it('does not hint installs for packages already present', async () => {
    const root = await makeProject()
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({
        dependencies: { '@hono/node-server': '1' },
        devDependencies: { '@types/node': '1', esbuild: '1', tsx: '1' },
      }),
    )

    const result = await kivo(root, 'set', 'runtime', 'node')

    expect(result.stdout).not.toContain('install:')
    expect(result.stdout).not.toContain('remove:')
  })

  it('rewrites runtime-dependent capability files', async () => {
    const root = await makeProject()
    await addAll(root)
    const nodeRoot = await makeProject('node')
    await addAll(nodeRoot)
    const dependent = [
      'src/config.ts',
      'src/shared/middleware/cors.middleware.ts',
      'src/shared/middleware/rate-limit.middleware.ts',
      'src/middleware.generated.ts',
    ]

    const result = await kivo(root, 'set', 'runtime', 'node')

    expect(result.code, result.stdout + result.stderr).toBe(0)
    expect(await snapshot(root, dependent)).toEqual(await snapshot(nodeRoot, dependent))
    expect(await read(root, 'src/config.ts')).toContain('TRUST_PROXY')
    const again = jsonOf(await kivo(root, 'set', 'runtime', 'node', '--json'))
    expect(again.changes.every((change) => change.type === 'skip')).toBe(true)
  })

  it('edited capability file conflicts', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')
    await kivo(root, 'add', 'cors', '--provider', 'hono')
    await writeFile(join(root, 'src/shared/middleware/cors.middleware.ts'), '// mine\n')

    const result = await kivo(root, 'set', 'runtime', 'node')

    expect(result.code).toBe(3)
    expect((await manifestOf(root)).runtime).toBe('cloudflare-workers')
  })

  it('warns about incompatible providers, exits 0 and keeps them', async () => {
    const root = await makeProject('node')
    await kivo(root, 'add', 'logger', '--provider', 'pino')

    const text = await kivo(root, 'set', 'runtime', 'cloudflare-workers', '--dry-run')
    expect(text.code).toBe(0)
    expect(text.stderr).toContain(
      'warning: logger provider "pino" does not support cloudflare-workers',
    )

    const json = await kivo(root, 'set', 'runtime', 'cloudflare-workers', '--json')
    expect(json.code).toBe(0)
    expect(jsonOf(json).warnings?.[0]).toContain('pino')
    expect((await manifestOf(root)).capabilities.logger.provider).toBe('pino')
    expect(existsSync(join(root, 'src/shared/adapters/pino-logger.adapter.ts'))).toBe(true)
  })

  it('round trips on projects whose manifest has no hashes for edge files', async () => {
    const root = await makeProject()
    expect((await manifestOf(root)).files['src/env.ts']).toBeUndefined()

    expect((await kivo(root, 'set', 'runtime', 'node')).code).toBe(0)
    expect((await kivo(root, 'set', 'runtime', 'cloudflare-workers')).code).toBe(0)
    expect(JSON.parse(await read(root, 'wrangler.jsonc')).name).toBe('my-api')
  })

  it('adopts a starter file that only differs by formatting', async () => {
    const root = await makeProject()
    const manifest = await manifestOf(root)
    delete manifest.files['src/index.ts']
    delete manifest.files['src/handlers.generated.ts']
    await writeFile(join(root, '.kivo/manifest.json'), JSON.stringify(manifest))
    await rm(join(root, 'src/handlers.generated.ts'))
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ devDependencies: { '@biomejs/biome': '*' } }),
    )
    await writeFile(join(root, 'biome.json'), '{}')
    const exec = (cmd: string, _args: string[], _cwd: string, input?: string) =>
      cmd.endsWith('biome') ? { code: 0, stdout: (input ?? '').replaceAll("'", '"') } : undefined
    await mkdir(join(root, 'node_modules/.bin'), { recursive: true })
    await writeFile(join(root, 'node_modules/.bin/biome'), '')
    await writeFile(
      join(root, 'src/index.ts'),
      'import { app } from "./app"\n\nexport default app\n',
    )

    const result = await runCli(['kivo', 'set', 'runtime', 'node'], { cwd: root, exec })

    expect(result.code, result.stdout + result.stderr).toBe(0)
  })

  it('never-managed file that differs from the starter has a distinct reason', async () => {
    const root = await makeProject()
    await writeFile(join(root, 'src/env.ts'), 'export type AppEnv = { Bindings: {} }\n')

    const result = await kivo(root, 'set', 'runtime', 'node')

    expect(result.code).toBe(3)
    expect(result.stdout).toContain(
      'conflict src/env.ts: not managed by kivo, differs from starter',
    )
  })

  it('warns that wrangler bindings are lost when switching to node', async () => {
    const root = await makeProject()
    await writeFile(
      join(root, 'wrangler.jsonc'),
      '{ "name": "my-api", // c\n "kv_namespaces": [{ "binding": "KV", "id": "x" }], "vars": { "A": "1" } }\n',
    )

    const result = await kivo(root, 'set', 'runtime', 'node', '--json')

    expect(result.code).toBe(3)
    const { warnings } = jsonOf(result)
    expect(warnings?.join('\n')).toMatch(/wrangler\.jsonc[\s\S]*kv_namespaces, vars[\s\S]*lost/)
  })

  it('does not warn about bindings for the starter wrangler.jsonc', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'set', 'runtime', 'node', '--json')

    expect(jsonOf(result).warnings).toBeUndefined()
  })
})

describe('set runtime warnings over the registry', () => {
  type Runtime = 'cloudflare-workers' | 'node'
  const runtimes: Runtime[] = ['cloudflare-workers', 'node']

  const supporting = (name: string, runtime: Runtime) =>
    Object.entries(capabilities[name]?.providers ?? {})
      .filter(([, entry]) => entry.runtimes.includes(runtime))
      .map(([provider]) => provider)

  const cases = Object.keys(capabilities).flatMap((name) =>
    Object.entries(capabilities[name]?.providers ?? {}).flatMap(([provider, entry]) =>
      entry.runtimes.flatMap((from) =>
        runtimes
          .filter((to) => to !== from)
          .map((to) => ({
            name,
            provider,
            from,
            to,
            supported: entry.runtimes.includes(to),
            alternative: entry.runtimeAlternative?.[to],
          })),
      ),
    ),
  )

  async function addWithRequirements(
    root: string,
    runtime: Runtime,
    name: string,
    provider: string,
  ) {
    const requires = capabilities[name]?.providers[provider]?.requires
    for (const required of requires?.capabilities ?? []) {
      if (required in (await manifestOf(root)).capabilities) continue
      const [first] = supporting(required, runtime)
      await addWithRequirements(root, runtime, required, first as string)
    }
    if (requires?.validation) {
      const set = await kivo(root, 'set', 'validation', requires.validation)
      expect(set.code, set.stderr).toBe(0)
    }
    const added = await kivo(root, 'add', name, '--provider', provider)
    expect(added.code, `${name} ${provider}\n${added.stderr}`).toBe(0)
  }

  async function install(from: Runtime, name: string, provider: string) {
    const root = await makeProject(from)
    await addWithRequirements(root, from, name, provider)
    return root
  }

  it('covers every async capability in the registry', () => {
    const names = new Set(cases.map((entry) => entry.name))
    for (const name of ['cache', 'queue', 'storage', 'mail', 'events', 'scheduler']) {
      expect(names.has(name), name).toBe(true)
    }
  })

  it.each(cases)(
    '$name $provider from $from to $to (supported: $supported)',
    async ({ name, provider, to, from, supported, alternative }) => {
      const root = await install(from, name, provider)

      const result = await kivo(root, 'set', 'runtime', to, '--json')

      expect(result.code, result.stdout + result.stderr).toBe(0)
      const warning = (jsonOf(result).warnings ?? []).find((text) =>
        text.includes(`${name} provider "${provider}" does not support ${to}`),
      )
      expect(warning !== undefined).toBe(!supported)
      if (warning !== undefined) {
        const [fallback] = supporting(name, to)
        if (fallback === undefined) expect(warning).not.toContain('Switch with')
        else
          expect(warning).toContain(
            `Switch with: kivo add ${name} --provider ${alternative ?? fallback}`,
          )
      }
      expect((await manifestOf(root)).capabilities[name].provider).toBe(provider)
    },
    60_000,
  )

  it('covers the v0.5 providers and none of them warns on either runtime', () => {
    const v05 = cases.filter((entry) =>
      ['resilience:native', 'http:fetch', 'telemetry:otel'].includes(
        `${entry.name}:${entry.provider}`,
      ),
    )
    expect(
      v05.map((entry) => `${entry.name}:${entry.provider}:${entry.from}>${entry.to}`).sort(),
    ).toEqual([
      'http:fetch:cloudflare-workers>node',
      'http:fetch:node>cloudflare-workers',
      'resilience:native:cloudflare-workers>node',
      'resilience:native:node>cloudflare-workers',
      'telemetry:otel:cloudflare-workers>node',
      'telemetry:otel:node>cloudflare-workers',
    ])
    expect(v05.every((entry) => entry.supported)).toBe(true)
  })

  type Expectation = {
    name: string
    provider: string
    from: Runtime
    to: Runtime
    switchTo?: string
  }

  const v06Expectations: Expectation[] = [
    {
      name: 'websocket',
      provider: 'durable-objects',
      from: 'cloudflare-workers',
      to: 'node',
      switchTo: 'hono',
    },
    { name: 'websocket', provider: 'hono', from: 'cloudflare-workers', to: 'node' },
    { name: 'websocket', provider: 'hono', from: 'node', to: 'cloudflare-workers' },
    {
      name: 'ai',
      provider: 'workers-ai',
      from: 'cloudflare-workers',
      to: 'node',
      switchTo: 'anthropic',
    },
    { name: 'ai', provider: 'anthropic', from: 'cloudflare-workers', to: 'node' },
    { name: 'ai', provider: 'anthropic', from: 'node', to: 'cloudflare-workers' },
    { name: 'mcp', provider: 'hono', from: 'cloudflare-workers', to: 'node' },
    { name: 'mcp', provider: 'hono', from: 'node', to: 'cloudflare-workers' },
  ]

  it.each(v06Expectations)(
    'v0.6 $name $provider from $from to $to warns only when unsupported',
    async ({ name, provider, from, to, switchTo }) => {
      const root = await install(from, name, provider)

      const result = await kivo(root, 'set', 'runtime', to, '--json')

      expect(result.code, result.stdout + result.stderr).toBe(0)
      const warnings = jsonOf(result).warnings ?? []
      if (switchTo === undefined) expect(warnings).toEqual([])
      else
        expect(warnings).toEqual([
          `${name} provider "${provider}" does not support ${to}. Switch with: kivo add ${name} --provider ${switchTo}`,
        ])
      expect((await manifestOf(root)).capabilities[name].provider).toBe(provider)
    },
    60_000,
  )

  it('covers every db provider as unsupported on its opposite runtime', () => {
    const unsupported = cases.filter((entry) => entry.name === 'db' && !entry.supported)
    expect(unsupported.map((entry) => entry.provider).sort()).toEqual([
      'drizzle-d1',
      'drizzle-postgres',
      'drizzle-sqlite',
      'prisma',
    ])
  })
})

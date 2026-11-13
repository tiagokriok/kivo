import { execFile } from 'node:child_process'
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { httpClientExampleFiles } from '../packages/cli/src/http-templates.js'
import type { Manifest } from '../packages/cli/src/manifest.js'
import { renderManifestFiles } from '../packages/cli/src/render.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const run = promisify(execFile)
const makeTempDir = useTempDirs()
const biome = join(import.meta.dirname, '../node_modules/.bin/biome')

const CLIENT = 'src/shared/http/client.ts'
const EXAMPLE = 'src/http/github.client.ts'
const EXAMPLE_TEST = 'src/http/github.client.test.ts'

type Client = { name: string; baseUrl: string }

const manifestFor = (runtime: Manifest['runtime'], httpClients: Client[] = []): Manifest => ({
  version: 1,
  runtime,
  validation: 'zod',
  modules: {},
  capabilities: { config: { provider: 'zod' }, http: { provider: 'fetch' } },
  jobs: [],
  schedules: [],
  listeners: [],
  httpClients,
  websockets: [],
  mcpTools: [],
  files: {},
})

const github: Client = { name: 'github', baseUrl: 'https://api.github.test' }
const billing: Client = { name: 'billing-api', baseUrl: 'https://billing.test/v2' }

async function makeProject(...flags: string[]) {
  const cwd = await makeTempDir()
  await runCli(['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', ...flags], {
    cwd,
  })
  return join(cwd, 'my-api')
}

const kivo = (root: string, ...args: string[]) => runCli(['kivo', ...args], { cwd: root })
const readManifest = async (root: string) =>
  JSON.parse(await readFile(join(root, '.kivo/manifest.json'), 'utf8'))

const withHttp = async (...flags: string[]) => {
  const root = await makeProject(...flags)
  await kivo(root, 'add', 'config', '--provider', 'zod')
  await kivo(root, 'add', 'http', '--provider', 'fetch')
  return root
}

type HttpClient = { get(url: string, options?: Record<string, unknown>): Promise<unknown> }
type Generated = {
  getHttpClient: (env?: Record<string, string>, name?: string) => HttpClient
  getConfig: (env?: Record<string, string>) => Record<string, unknown>
  example: (env: Record<string, string>) => Promise<unknown>
}

async function loadGenerated(runtime: Manifest['runtime'], clients: Client[]): Promise<Generated> {
  const dir = await makeTempDir()
  const files: Record<string, string> = {
    ...renderManifestFiles(manifestFor(runtime, clients)),
    ...Object.assign({}, ...clients.map((client) => httpClientExampleFiles(client.name))),
  }
  await symlink(join(import.meta.dirname, '../node_modules'), join(dir, 'node_modules'))
  for (const [path, contents] of Object.entries(files)) {
    const wanted =
      path === 'src/config.ts' || path.startsWith('src/shared/') || path.startsWith('src/http/')
    if (!wanted || path.endsWith('.test.ts')) continue
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), contents)
  }
  const client = await import(join(dir, CLIENT))
  const config = await import(join(dir, 'src/config.ts'))
  const exampleModule = clients[0]
    ? await import(join(dir, `src/http/${clients[0].name}.client.ts`))
    : {}
  const example = Object.values(exampleModule).find((value) => typeof value === 'function')
  return {
    getHttpClient: client.getHttpClient,
    getConfig: config.getConfig,
    example: example as Generated['example'],
  }
}

type Call = { url: string; headers: Headers }

const stubFetch = (body: unknown = { ok: true }) => {
  const calls: Call[] = []
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    calls.push({ url: String(input), headers: new Headers(init?.headers) })
    return Response.json(body)
  })
  return calls
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe.each(['cloudflare-workers', 'node'] as const)(
  'generated named clients (%s)',
  (runtime) => {
    it('sends requests to the configured base url with the bearer token', async () => {
      const calls = stubFetch()
      const { getHttpClient } = await loadGenerated(runtime, [github, billing])
      const env = {
        HTTP_GITHUB_TOKEN: 's3cret',
        HTTP_BILLING_API_BASE_URL: 'https://override.test',
      }

      await getHttpClient(env, 'github').get('/repos')
      await getHttpClient(env, 'billing-api').get('/invoices')

      expect(calls[0]?.url).toBe('https://api.github.test/repos')
      expect(calls[0]?.headers.get('authorization')).toBe('Bearer s3cret')
      expect(calls[1]?.url).toBe('https://override.test/invoices')
      expect(calls[1]?.headers.has('authorization')).toBe(false)
    })

    it('keeps the unnamed client on HTTP_BASE_URL', async () => {
      const calls = stubFetch()
      const { getHttpClient } = await loadGenerated(runtime, [github])

      await getHttpClient({ HTTP_BASE_URL: 'https://default.test' }).get('/ping')

      expect(calls[0]?.url).toBe('https://default.test/ping')
      expect(calls[0]?.headers.has('authorization')).toBe(false)
    })

    it('caches one client per env and name', async () => {
      const { getHttpClient } = await loadGenerated(runtime, [github, billing])
      const env = {}

      expect(getHttpClient(env, 'github')).toBe(getHttpClient(env, 'github'))
      expect(getHttpClient(env, 'github')).not.toBe(getHttpClient(env, 'billing-api'))
      expect(getHttpClient(env, 'github')).not.toBe(getHttpClient(env))
      expect(getHttpClient(env, 'github')).not.toBe(getHttpClient({}, 'github'))
    })

    it('requires the token in production, only for named clients', async () => {
      const { getConfig } = await loadGenerated(runtime, [github, billing])

      expect(() => getConfig({ APP_ENV: 'production' })).toThrow(/HTTP_GITHUB_TOKEN/)
      expect(() => getConfig({ APP_ENV: 'production' })).toThrow(/HTTP_BILLING_API_TOKEN/)
      expect(() =>
        getConfig({ APP_ENV: 'production', HTTP_GITHUB_TOKEN: 'a', HTTP_BILLING_API_TOKEN: 'b' }),
      ).not.toThrow()
      expect(() => getConfig({})).not.toThrow()
    })

    it('rejects an invalid base url override', async () => {
      const { getConfig } = await loadGenerated(runtime, [github])

      expect(() => getConfig({ HTTP_GITHUB_BASE_URL: 'not a url' })).toThrow(/HTTP_GITHUB_BASE_URL/)
    })

    it('runs the generated typed example against the client', async () => {
      const calls = stubFetch({ ok: true })
      const { example } = await loadGenerated(runtime, [github])

      await expect(example({ HTTP_GITHUB_TOKEN: 't' })).resolves.toEqual({ ok: true })
      expect(calls[0]?.url).toBe('https://api.github.test/')
    })

    it('without clients the client file keeps the plain signature', async () => {
      const calls = stubFetch()
      const { getHttpClient } = await loadGenerated(runtime, [])

      await getHttpClient({ HTTP_BASE_URL: 'https://plain.test' }).get('/x')

      expect(calls[0]?.url).toBe('https://plain.test/x')
    })
  },
)

describe('rendered files are byte-identical to biome format', () => {
  const longName = 'a-very-long-client-nam'
  it.each([
    ['cloudflare-workers', [github]],
    ['node', [github, billing]],
    ['node', [{ name: 'a', baseUrl: 'https://a.test' }]],
    ['node', [{ name: 'mid', baseUrl: `https://example.com/${'b'.repeat(57)}` }]],
    [
      'cloudflare-workers',
      [{ name: longName, baseUrl: 'https://a-very-long-host.example.com/api/v1/things' }, github],
    ],
  ] as const)('%s %j', async (runtime, clients) => {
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
    const rendered = renderManifestFiles(manifestFor(runtime, [...clients]))
    const contents = [
      rendered['src/config.ts'] as string,
      rendered[CLIENT] as string,
      ...clients.flatMap((client) => Object.values(httpClientExampleFiles(client.name))),
    ]
    const written: string[] = []
    for (const [index, text] of contents.entries()) {
      const file = join(dir, `${index}.ts`)
      await writeFile(file, text)
      written.push(file)
    }

    await expect(run(biome, ['check', '--config-path', dir, ...written])).resolves.toBeDefined()
  })
})

describe.each(['cloudflare-workers', 'node'] as const)('kivo g http-client (%s)', (runtime) => {
  const flags = runtime === 'node' ? ['--runtime', 'node'] : []
  const create = () => withHttp(...flags)
  const generate = (root: string, name = 'github', url = 'https://api.github.test') =>
    kivo(root, 'g', 'http-client', name, '--base-url', url)

  it('without http exits 2 with a hint and writes nothing', async () => {
    const root = await makeProject(...flags)

    const result = await generate(root)

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('kivo add http --provider fetch')
    expect((await readManifest(root)).httpClients ?? []).toEqual([])
  })

  it('creates example and test, updates client and config, records the client', async () => {
    const root = await create()

    const result = await generate(root)

    expect(result.code, result.stderr).toBe(0)
    for (const path of [EXAMPLE, EXAMPLE_TEST]) {
      expect(result.stdout).toContain(`create ${path}`)
      expect(await readFile(join(root, path), 'utf8')).toBeTruthy()
    }
    expect(result.stdout).toContain(`update ${CLIENT}`)
    expect(result.stdout).toContain('update src/config.ts')
    expect((await readManifest(root)).httpClients).toEqual([
      { name: 'github', baseUrl: 'https://api.github.test' },
    ])
  })

  it('rerun changes nothing, a changed url updates the config and manifest only', async () => {
    const root = await create()
    await generate(root)

    const rerun = await generate(root)
    const changed = await generate(root, 'github', 'https://api.github.example')

    expect(rerun.code).toBe(0)
    expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)
    expect(changed.code).toBe(0)
    expect(changed.stdout).toContain('update src/config.ts')
    expect(changed.stdout).not.toContain(`create ${EXAMPLE}`)
    expect((await readManifest(root)).httpClients).toEqual([
      { name: 'github', baseUrl: 'https://api.github.example' },
    ])
  })

  it('--dry-run writes nothing', async () => {
    const root = await create()

    const result = await kivo(
      root,
      'g',
      'http-client',
      'github',
      '--base-url',
      'https://x.test',
      '--dry-run',
    )

    expect(result.code).toBe(0)
    expect(result.stdout).toContain(`create ${EXAMPLE}`)
    expect((await readManifest(root)).httpClients ?? []).toEqual([])
  })

  it.each([
    [['http-client']],
    [['http-client', 'Github', '--base-url', 'https://x.test']],
    [['http-client', 'a_b', '--base-url', 'https://x.test']],
    [['http-client', 'a'.repeat(25), '--base-url', 'https://x.test']],
    [['http-client', 'github']],
    [['http-client', 'github', '--base-url', 'nope']],
    [['http-client', 'github', '--base-url', 'ftp://x.test']],
    [['http-client', 'github', '--base-url', 'https://user:pw@x.test']],
    [['http-client', 'a', 'b', '--base-url', 'https://x.test']],
    [['module', 'github', '--base-url', 'https://x.test']],
  ])('rejects %j with exit 2', async (args) => {
    const root = await create()

    const result = await kivo(root, 'g', ...args)

    expect(result.code).toBe(2)
    expect((await readManifest(root)).httpClients ?? []).toEqual([])
  })

  it('rejects names that collide on the same identifier', async () => {
    const root = await create()
    await generate(root, 'a-1')

    expect((await generate(root, 'a1')).code).toBe(2)
  })

  it('swapping the runtime re-renders client and config but keeps edited examples', async () => {
    const root = await create()
    await generate(root)
    const path = join(root, EXAMPLE)
    const edited = `${await readFile(path, 'utf8')}\nexport const marker = 1\n`
    await writeFile(path, edited)
    const before = await readFile(join(root, CLIENT), 'utf8')

    const swapped = await kivo(
      root,
      'set',
      'runtime',
      runtime === 'node' ? 'cloudflare-workers' : 'node',
    )

    expect(swapped.code, swapped.stdout + swapped.stderr).toBe(0)
    expect(await readFile(join(root, CLIENT), 'utf8')).not.toBe(before)
    expect(await readFile(path, 'utf8')).toBe(edited)
    expect((await readManifest(root)).httpClients).toHaveLength(1)
  })

  it('--json carries the changes', async () => {
    const root = await create()

    const result = await kivo(
      root,
      'g',
      'http-client',
      'github',
      '--base-url',
      'https://x.test',
      '--json',
    )

    expect(result.code).toBe(0)
    expect(result.json).toMatchObject({ ok: true, code: 0 })
  })
})

describe('long base urls and hand-edited manifests', () => {
  it('keeps the generated config biome-clean with a 120-char --base-url', async () => {
    const root = await withHttp('--runtime', 'node')
    const url = `https://example.com/${'a'.repeat(100)}`

    const result = await kivo(root, 'g', 'http-client', 'github', '--base-url', url)

    expect(result.code, result.stderr).toBe(0)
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
    await writeFile(join(dir, 'config.ts'), await readFile(join(root, 'src/config.ts'), 'utf8'))
    await writeFile(join(dir, 'client.ts'), await readFile(join(root, CLIENT), 'utf8'))

    await expect(
      run(biome, ['check', '--config-path', dir, join(dir, 'config.ts'), join(dir, 'client.ts')]),
    ).resolves.toBeDefined()
  })

  it.each([
    [{ name: 'Bad_Name', baseUrl: 'https://x.test' }],
    [{ name: 'github', baseUrl: 'not a url' }],
    [{ name: 'github', baseUrl: 'ftp://x.test' }],
    [{ name: 'github', baseUrl: 'https://user:pw@x.test' }],
  ])('rejects a manifest with the client %j', async (client) => {
    const root = await withHttp('--runtime', 'node')
    const manifest = await readManifest(root)
    manifest.httpClients = [client]
    await writeFile(join(root, '.kivo/manifest.json'), JSON.stringify(manifest))

    const result = await kivo(root, 'g', 'job', 'x')

    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('httpClients')
  })
})

describe('--base-url flag', () => {
  it('is only valid for http-client', async () => {
    const root = await withHttp('--runtime', 'node')

    const result = await kivo(root, 'g', 'job', 'x', '--base-url', 'https://x.test')

    expect(result.code).toBe(2)
  })
})

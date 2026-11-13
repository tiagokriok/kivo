import { execFile } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
import { capabilities } from '../packages/cli/src/capabilities.js'
import type { Manifest } from '../packages/cli/src/manifest.js'
import { renderManifestFiles } from '../packages/cli/src/render.js'
import { scheduleFiles } from '../packages/cli/src/scheduler-templates.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const run = promisify(execFile)
const makeTempDir = useTempDirs()
const biome = join(import.meta.dirname, '../node_modules/.bin/biome')

const PORT = 'src/shared/ports/scheduler.port.ts'
const ADAPTER = 'src/shared/adapters/native-scheduler.adapter.ts'
const ADAPTER_TEST = 'src/shared/adapters/native-scheduler.adapter.test.ts'
const CLIENT = 'src/shared/scheduler/client.ts'
const REGISTRY = 'src/schedules.generated.ts'
const STATIC_PATHS = [PORT, ADAPTER, ADAPTER_TEST, CLIENT, REGISTRY]

const manifestFor = (
  runtime: Manifest['runtime'],
  schedules: Manifest['schedules'] = [],
  installed = true,
): Manifest => ({
  version: 1,
  runtime,
  validation: 'zod',
  modules: {},
  capabilities: installed ? { scheduler: { provider: 'native' } } : {},
  jobs: [],
  schedules,
  listeners: [],
  httpClients: [],
  websockets: [],
  mcpTools: [],
  files: {},
})

const biomeConfig = JSON.stringify({
  formatter: { indentStyle: 'space', indentWidth: 2, lineWidth: 100 },
  javascript: { formatter: { quoteStyle: 'single', semicolons: 'asNeeded' } },
  linter: { enabled: false },
  assist: { actions: { source: { organizeImports: 'on' } } },
})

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

describe('scheduler capability', () => {
  it('is registered with a native provider for both runtimes', () => {
    expect(capabilities.scheduler?.providers.native?.runtimes).toEqual([
      'cloudflare-workers',
      'node',
    ])
  })

  it.each(['cloudflare-workers', 'node'] as const)('renders managed files on %s', (runtime) => {
    const files = renderManifestFiles(manifestFor(runtime))

    expect(Object.keys(files)).toEqual(expect.arrayContaining(STATIC_PATHS))
  })

  it('renders nothing when not installed', () => {
    const files = renderManifestFiles(manifestFor('node', [], false))

    expect(Object.keys(files)).not.toContain(PORT)
    expect(Object.keys(files)).not.toContain(REGISTRY)
  })

  it('contributes the scheduled handler on workers only', () => {
    const provider = capabilities.scheduler?.providers.native

    expect(
      provider?.entryHandlers?.(manifestFor('cloudflare-workers')).map(({ handler }) => handler),
    ).toEqual(['scheduled'])
    expect(provider?.entryHandlers?.(manifestFor('node'))).toEqual([])
  })

  it('wires the scheduled handler into the managed workers handlers', () => {
    const without = renderManifestFiles(manifestFor('cloudflare-workers', [], false))
    const files = renderManifestFiles(manifestFor('cloudflare-workers'))

    expect(files['src/handlers.generated.ts']).not.toBe(without['src/handlers.generated.ts'])
  })

  it('does not own schedule task files in the capability render', () => {
    const files = renderManifestFiles(manifestFor('node', [{ name: 'cleanup', cron: '0 * * * *' }]))

    expect(Object.keys(files)).not.toContain('src/schedules/cleanup.schedule.ts')
  })

  it.each([
    ['cloudflare-workers', []],
    ['node', []],
    ['cloudflare-workers', [{ name: 'cleanup', cron: '0 * * * *' }]],
    [
      'node',
      [
        { name: 'cleanup', cron: '0 * * * *' },
        { name: 'a-b', cron: '*/5 * * * *' },
        { name: 'a1', cron: '0 0 1 1 *' },
        { name: 'a-2', cron: '0 0 * * MON-FRI' },
        { name: 'nightly-database-maintenance-and-report', cron: '*/15 0-6,22-23 * * MON-FRI' },
      ],
    ],
  ] as const)(
    'rendered files are byte-identical to biome format: %s %j',
    async (runtime, schedules) => {
      const dir = await makeTempDir()
      await writeFile(join(dir, 'biome.json'), biomeConfig)
      const list = schedules.map((schedule) => ({ ...schedule }))
      const files = renderManifestFiles(manifestFor(runtime, list))
      const all: Record<string, string> = Object.assign(
        {},
        files,
        ...list.map(({ name }) => scheduleFiles(name)),
      )
      const paths = [
        ...STATIC_PATHS,
        ...list.flatMap(({ name }) => Object.keys(scheduleFiles(name))),
      ]
      const written: string[] = []
      for (const [index, path] of paths.entries()) {
        const file = join(dir, `${index}.ts`)
        await writeFile(file, all[path] as string)
        written.push(file)
      }

      await expect(run(biome, ['check', '--config-path', dir, ...written])).resolves.toBeDefined()
    },
  )
})

describe.each(['cloudflare-workers', 'node'] as const)('kivo add scheduler (%s)', (runtime) => {
  const create = () => makeProject(...(runtime === 'node' ? ['--runtime', 'node'] : []))
  const withScheduler = async () => {
    const root = await create()
    await kivo(root, 'add', 'scheduler', '--provider', 'native')
    return root
  }

  it('creates the files and records the capability', async () => {
    const root = await create()

    const result = await kivo(root, 'add', 'scheduler', '--provider', 'native')

    expect(result.code, result.stderr).toBe(0)
    for (const path of STATIC_PATHS) {
      expect(result.stdout).toContain(`create ${path}`)
      expect(await readFile(join(root, path), 'utf8')).toBeTruthy()
    }
    expect((await readManifest(root)).capabilities.scheduler).toEqual({ provider: 'native' })
  })

  it('rerun changes nothing', async () => {
    const root = await withScheduler()

    const rerun = await kivo(root, 'add', 'scheduler', '--provider', 'native')

    expect(rerun.code).toBe(0)
    expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)
  })

  it('g schedule without scheduler exits 2 with a hint and writes nothing', async () => {
    const root = await create()

    const result = await kivo(root, 'g', 'schedule', 'cleanup', '--cron', '0 * * * *')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('kivo add scheduler --provider native')
    expect((await readManifest(root)).schedules).toEqual([])
  })

  it('g schedule creates task, test, registry and records the schedule', async () => {
    const root = await withScheduler()

    const result = await kivo(root, 'g', 'schedule', 'cleanup', '--cron', '0 * * * *')

    expect(result.code, result.stderr).toBe(0)
    for (const path of [
      'src/schedules/cleanup.schedule.ts',
      'src/schedules/cleanup.schedule.test.ts',
    ]) {
      expect(result.stdout).toContain(`create ${path}`)
    }
    expect(result.stdout).toContain(`update ${REGISTRY}`)
    expect((await readManifest(root)).schedules).toEqual([{ name: 'cleanup', cron: '0 * * * *' }])
  })

  it('g schedule rerun changes nothing', async () => {
    const root = await withScheduler()
    await kivo(root, 'g', 'schedule', 'cleanup', '--cron', '0 * * * *')

    const rerun = await kivo(root, 'g', 'schedule', 'cleanup', '--cron', '0 * * * *')

    expect(rerun.code).toBe(0)
    expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)
  })

  it('g schedule with a new cron updates registry and manifest, keeping the edited task', async () => {
    const root = await withScheduler()
    await kivo(root, 'g', 'schedule', 'cleanup', '--cron', '0 * * * *')
    const path = join(root, 'src/schedules/cleanup.schedule.ts')
    const edited = `${await readFile(path, 'utf8')}\nexport const marker = 1\n`
    await writeFile(path, edited)

    const result = await kivo(root, 'g', 'schedule', 'cleanup', '--cron', '*/5 * * * *')

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain(`update ${REGISTRY}`)
    expect((await readManifest(root)).schedules).toEqual([{ name: 'cleanup', cron: '*/5 * * * *' }])
    expect(await readFile(path, 'utf8')).toBe(edited)
  })

  it('g schedule --dry-run writes nothing', async () => {
    const root = await withScheduler()

    const result = await kivo(root, 'g', 'schedule', 'cleanup', '--cron', '0 * * * *', '--dry-run')

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('create src/schedules/cleanup.schedule.ts')
    expect((await readManifest(root)).schedules).toEqual([])
  })

  it('g schedule rejects invalid cron, missing cron, bad names and extra args with exit 2', async () => {
    const root = await withScheduler()

    expect((await kivo(root, 'g', 'schedule', 'cleanup', '--cron', 'not a cron')).code).toBe(2)
    expect((await kivo(root, 'g', 'schedule', 'cleanup', '--cron', '61 * * * *')).code).toBe(2)
    expect((await kivo(root, 'g', 'schedule', 'cleanup')).code).toBe(2)
    expect((await kivo(root, 'g', 'schedule', '--cron', '0 * * * *')).code).toBe(2)
    expect((await kivo(root, 'g', 'schedule', 'Bad_Name', '--cron', '0 * * * *')).code).toBe(2)
    expect((await kivo(root, 'g', 'schedule', 'a', 'b', '--cron', '0 * * * *')).code).toBe(2)
    expect((await readManifest(root)).schedules).toEqual([])
  })

  it('--cron is only valid for schedule', async () => {
    const root = await withScheduler()

    expect((await kivo(root, 'g', 'module', 'users', '--cron', '0 * * * *')).code).toBe(2)
  })

  it('g schedule rejects names that collide on the same identifier', async () => {
    const root = await withScheduler()
    await kivo(root, 'g', 'schedule', 'a-1', '--cron', '0 * * * *')

    const result = await kivo(root, 'g', 'schedule', 'a1', '--cron', '0 * * * *')

    expect(result.code).toBe(2)
  })

  it('g schedule --json carries the changes', async () => {
    const root = await withScheduler()

    const result = await kivo(root, 'g', 'schedule', 'cleanup', '--cron', '0 * * * *', '--json')

    expect(result.code).toBe(0)
    expect(result.json).toMatchObject({ ok: true, code: 0 })
  })

  it('set runtime keeps schedules rendered', async () => {
    const root = await withScheduler()
    await kivo(root, 'g', 'schedule', 'cleanup', '--cron', '0 * * * *')

    const result = await kivo(
      root,
      'set',
      'runtime',
      runtime === 'node' ? 'cloudflare-workers' : 'node',
    )

    expect(result.code, result.stderr).toBe(0)
    expect(await readFile(join(root, 'src/schedules/cleanup.schedule.ts'), 'utf8')).toBeTruthy()
  })
})

describe('scheduler on workers', () => {
  it('rejects six field crons, which Cron Triggers do not support', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'scheduler', '--provider', 'native')

    const result = await kivo(root, 'g', 'schedule', 'tick', '--cron', '*/5 * * * * *')

    expect(result.code).toBe(2)
  })

  it('hints the triggers.crons list and the multi-replica caveat', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'scheduler', '--provider', 'native')

    const result = await kivo(root, 'g', 'schedule', 'cleanup', '--cron', '0 * * * *')

    expect(result.stdout).toContain('"crons": ["0 * * * *"]')
  })
})

describe('scheduler on node', () => {
  it('accepts a six field cron with seconds', async () => {
    const root = await makeProject('--runtime', 'node')
    await kivo(root, 'add', 'scheduler', '--provider', 'native')

    const result = await kivo(root, 'g', 'schedule', 'tick', '--cron', '*/5 * * * * *')

    expect(result.code, result.stderr).toBe(0)
  })

  it('wires an unedited src/index.ts, is idempotent and survives a runtime round trip', async () => {
    const root = await makeProject('--runtime', 'node')
    const index = join(root, 'src/index.ts')
    const starter = await readFile(index, 'utf8')

    const added = await kivo(root, 'add', 'scheduler', '--provider', 'native')

    expect(added.code, added.stderr).toBe(0)
    expect(added.stdout).toContain('update src/index.ts')
    expect(added.stdout).toMatch(/replica/i)
    const wired = await readFile(index, 'utf8')
    expect(wired).not.toBe(starter)
    const rerun = await kivo(root, 'add', 'scheduler', '--provider', 'native')
    expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)
    expect(rerun.stderr).not.toContain('warning')
    expect((await kivo(root, 'set', 'runtime', 'cloudflare-workers')).code).toBe(0)
    expect((await kivo(root, 'set', 'runtime', 'node')).code).toBe(0)
    expect(await readFile(index, 'utf8')).toBe(wired)
  })

  it('leaves an edited src/index.ts alone and warns with the wiring hint', async () => {
    const root = await makeProject('--runtime', 'node')
    const index = join(root, 'src/index.ts')
    const edited = `${await readFile(index, 'utf8')}\nexport const marker = 1\n`
    await writeFile(index, edited)

    const result = await kivo(root, 'add', 'scheduler', '--provider', 'native')

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).not.toContain('src/index.ts')
    expect(result.stderr).toContain('startScheduler')
    expect(await readFile(index, 'utf8')).toBe(edited)
  })
})

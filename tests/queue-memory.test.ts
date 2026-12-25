import { execFile } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { capabilities } from '../packages/cli/src/capabilities.js'
import type { Manifest } from '../packages/cli/src/manifest.js'
import { jobFiles } from '../packages/cli/src/queue-templates.js'
import { renderManifestFiles } from '../packages/cli/src/render.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const run = promisify(execFile)
const makeTempDir = useTempDirs()
const biome = join(import.meta.dirname, '../node_modules/.bin/biome')

const PORT = 'src/shared/ports/queue.port.ts'
const ADAPTER = 'src/shared/adapters/memory-queue.adapter.ts'
const ADAPTER_TEST = 'src/shared/adapters/memory-queue.adapter.test.ts'
const DISPATCH = 'src/shared/queue/dispatch.ts'
const CLIENT = 'src/shared/queue/client.ts'
const REGISTRY = 'src/jobs.generated.ts'
const STATIC_PATHS = [PORT, ADAPTER, ADAPTER_TEST, DISPATCH, CLIENT, REGISTRY]

const manifestFor = (
  runtime: Manifest['runtime'],
  jobs: string[] = [],
  installed = true,
): Manifest => ({
  version: 1,
  runtime,
  validation: 'zod',
  modules: {},
  capabilities: installed ? { queue: { provider: 'memory' } } : {},
  jobs: jobs.map((name) => ({ name })),
  schedules: [],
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

describe('queue capability', () => {
  it('is registered with a memory provider for both runtimes', () => {
    expect(capabilities.queue?.providers.memory?.runtimes).toEqual(['cloudflare-workers', 'node'])
  })

  it('renders port, adapter, test, dispatch, client and an empty registry', () => {
    const files = renderManifestFiles(manifestFor('node'))

    expect(Object.keys(files)).toEqual(expect.arrayContaining(STATIC_PATHS))
  })

  it('renders nothing when not installed', () => {
    const files = renderManifestFiles(manifestFor('node', [], false))

    expect(Object.keys(files)).not.toContain(PORT)
    expect(Object.keys(files)).not.toContain(REGISTRY)
  })

  it('does not own job files in the capability render', () => {
    const files = renderManifestFiles(manifestFor('node', ['send-welcome']))

    expect(Object.keys(files)).not.toContain('src/jobs/send-welcome.job.ts')
    expect(Object.keys(files)).toContain(REGISTRY)
  })

  it.each([
    ['cloudflare-workers', []],
    ['node', []],
    ['cloudflare-workers', ['send-welcome', 'user', 'order-paid-in-full']],
    ['node', ['send-welcome', 'user', 'order-paid-in-full']],
    ['node', ['a', 'a-1', 'a-b', 'a-b-c', 'a-bc', 'a1', 'a10', 'a2', 'ab', 'a_b']],
    ['node', ['a2', 'a10', 'a-b', 'a_b']],
  ] as const)('rendered files are byte-identical to biome format: %s %j', async (runtime, jobs) => {
    const dir = await makeTempDir()
    await writeFile(join(dir, 'biome.json'), biomeConfig)
    const files = renderManifestFiles(manifestFor(runtime, [...jobs]))
    const all: Record<string, string> = Object.assign(
      {},
      files,
      ...jobs.map((job) => jobFiles(job)),
    )
    const paths = [...STATIC_PATHS, ...jobs.flatMap((job) => Object.keys(jobFiles(job)))]
    const written: string[] = []
    for (const [index, path] of paths.entries()) {
      const file = join(dir, `${index}.ts`)
      await writeFile(file, all[path] as string)
      written.push(file)
    }

    await expect(run(biome, ['check', '--config-path', dir, ...written])).resolves.toBeDefined()
  })
})

type Queue = {
  enqueue(job: string, payload: unknown): Promise<void>
  idle(): Promise<void>
}

type Definition = {
  schema: z.ZodType
  handler: (
    payload: never,
    ctx: { env: object; attempt: number; enqueue: Queue['enqueue'] },
  ) => void | Promise<void>
}

type QueueOptions = {
  env?: object
  waitUntil?: (promise: Promise<unknown>) => void
  logger?: { error: (message: string, fields?: Record<string, unknown>) => void }
  maxAttempts?: number
  retryDelayMs?: number
}

async function loadQueue(jobs: Record<string, Definition>, options: QueueOptions = {}) {
  const dir = await makeTempDir()
  const files = renderManifestFiles(manifestFor('node'))
  await mkdir(join(dir, 'ports'))
  await mkdir(join(dir, 'adapters'))
  await mkdir(join(dir, 'queue'))
  await writeFile(join(dir, 'ports/queue.port.ts'), files[PORT] as string)
  await writeFile(join(dir, 'queue/dispatch.ts'), files[DISPATCH] as string)
  await writeFile(join(dir, 'adapters/adapter.ts'), files[ADAPTER] as string)
  const module = (await import(join(dir, 'adapters/adapter.ts'))) as {
    createMemoryQueue: (jobs: unknown, options?: unknown) => Queue
  }
  return module.createMemoryQueue(jobs, options)
}

describe('memory queue adapter', () => {
  const schema = z.object({ id: z.string() })

  it('runs the handler with the parsed payload', async () => {
    const handler = vi.fn()
    const queue = await loadQueue({ 'send-welcome': { schema, handler } })

    await queue.enqueue('send-welcome', { id: 'u1' })
    await queue.idle()

    expect(handler).toHaveBeenCalledExactlyOnceWith({ id: 'u1' }, expect.anything())
  })

  it('rejects an invalid payload at enqueue and never runs the handler', async () => {
    const handler = vi.fn()
    const queue = await loadQueue({ 'send-welcome': { schema, handler } })

    await expect(queue.enqueue('send-welcome', { id: 1 })).rejects.toThrow()
    await queue.idle()

    expect(handler).not.toHaveBeenCalled()
  })

  it('rejects an unknown job at enqueue', async () => {
    const queue = await loadQueue({})

    await expect(queue.enqueue('nope', {})).rejects.toThrow(/unknown job/)
  })

  it('does not share the payload object with the caller', async () => {
    const handler = vi.fn()
    const queue = await loadQueue({ 'send-welcome': { schema, handler } })
    const payload = { id: 'u1' }

    await queue.enqueue('send-welcome', payload)
    payload.id = 'changed'
    await queue.idle()

    expect(handler).toHaveBeenCalledWith({ id: 'u1' }, expect.anything())
  })

  it('retries a failing handler until it succeeds and logs each failure', async () => {
    const logger = { error: vi.fn() }
    const handler = vi
      .fn()
      .mockRejectedValueOnce(new Error('one'))
      .mockRejectedValueOnce(new Error('two'))
      .mockResolvedValueOnce(undefined)
    const queue = await loadQueue({ 'send-welcome': { schema, handler } }, { logger })

    await queue.enqueue('send-welcome', { id: 'u1' })
    await queue.idle()

    expect(handler).toHaveBeenCalledTimes(3)
    expect(logger.error).toHaveBeenCalledTimes(2)
  })

  it('gives up after maxAttempts, logs the failure and keeps running other jobs', async () => {
    const logger = { error: vi.fn() }
    const boom = new Error('boom')
    const failing = vi.fn().mockRejectedValue(boom)
    const healthy = vi.fn()
    const queue = await loadQueue(
      { failing: { schema, handler: failing }, healthy: { schema, handler: healthy } },
      { logger, maxAttempts: 2 },
    )

    await expect(queue.enqueue('failing', { id: 'u1' })).resolves.toBeUndefined()
    await queue.enqueue('healthy', { id: 'u1' })
    await queue.idle()

    expect(failing).toHaveBeenCalledTimes(2)
    expect(healthy).toHaveBeenCalledOnce()
    expect(logger.error).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ job: 'failing', attempt: 2, error: boom }),
    )
  })

  it('waits retryDelayMs between attempts', async () => {
    vi.useFakeTimers()
    try {
      const handler = vi.fn().mockRejectedValueOnce(new Error('x')).mockResolvedValueOnce(undefined)
      const queue = await loadQueue(
        { 'send-welcome': { schema, handler } },
        { logger: { error: vi.fn() }, retryDelayMs: 1000 },
      )

      await queue.enqueue('send-welcome', { id: 'u1' })
      await vi.advanceTimersByTimeAsync(999)
      expect(handler).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      await queue.idle()

      expect(handler).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('hands handlers the env and the attempt number', async () => {
    const env = { APP_ENV: 'test' }
    const handler = vi.fn().mockRejectedValueOnce(new Error('x')).mockResolvedValueOnce(undefined)
    const queue = await loadQueue(
      { greet: { schema, handler } },
      { env, logger: { error: vi.fn() } },
    )

    await queue.enqueue('greet', { id: 'u1' })
    await queue.idle()

    expect(handler.mock.calls.map(([, ctx]) => ctx.attempt)).toEqual([1, 2])
    expect(handler.mock.calls[1]?.[1].env).toBe(env)
  })

  it('hands handlers a ctx that enqueues other jobs', async () => {
    const child = vi.fn()
    const queue = await loadQueue({
      parent: { schema, handler: (payload, ctx) => ctx.enqueue('child', payload) },
      child: { schema, handler: child },
    })

    await queue.enqueue('parent', { id: 'u1' })
    await queue.idle()

    expect(child).toHaveBeenCalledExactlyOnceWith({ id: 'u1' }, expect.anything())
  })

  it('validates payloads enqueued through ctx', async () => {
    const logger = { error: vi.fn() }
    const queue = await loadQueue(
      { parent: { schema, handler: (_payload, ctx) => ctx.enqueue('parent', { id: 1 }) } },
      { logger, maxAttempts: 1 },
    )

    await queue.enqueue('parent', { id: 'u1' })
    await queue.idle()

    expect(logger.error).toHaveBeenCalledOnce()
  })

  it('hands each task to waitUntil when provided', async () => {
    const waitUntil = vi.fn()
    const queue = await loadQueue({ greet: { schema, handler: vi.fn() } }, { waitUntil })

    await queue.enqueue('greet', { id: 'u1' })

    expect(waitUntil).toHaveBeenCalledOnce()
    expect(waitUntil.mock.calls[0]?.[0]).toBeInstanceOf(Promise)
  })

  it('rejects invalid options', async () => {
    await expect(loadQueue({}, { maxAttempts: 0 })).rejects.toThrow(RangeError)
  })
})

describe.each(['cloudflare-workers', 'node'] as const)('kivo add queue (%s)', (runtime) => {
  const create = () => makeProject(...(runtime === 'node' ? ['--runtime', 'node'] : []))
  const withQueue = async () => {
    const root = await create()
    await kivo(root, 'add', 'queue', '--provider', 'memory')
    return root
  }

  it('creates the files and records the capability', async () => {
    const root = await create()

    const result = await kivo(root, 'add', 'queue', '--provider', 'memory')

    expect(result.code).toBe(0)
    for (const path of STATIC_PATHS) {
      expect(result.stdout).toContain(`create ${path}`)
      expect(await readFile(join(root, path), 'utf8')).toBeTruthy()
    }
    expect((await readManifest(root)).capabilities.queue).toEqual({ provider: 'memory' })
  })

  it('rerun changes nothing', async () => {
    const root = await withQueue()

    const rerun = await kivo(root, 'add', 'queue', '--provider', 'memory')

    expect(rerun.code).toBe(0)
    expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)
  })

  it('g job without queue exits 2 with a hint and writes nothing', async () => {
    const root = await create()

    const result = await kivo(root, 'g', 'job', 'send-welcome')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('kivo add queue --provider memory')
    expect((await readManifest(root)).jobs).toEqual([])
  })

  it('g job creates job, test, registry and records the job', async () => {
    const root = await withQueue()

    const result = await kivo(root, 'g', 'job', 'send-welcome')

    expect(result.code).toBe(0)
    for (const path of ['src/jobs/send-welcome.job.ts', 'src/jobs/send-welcome.job.test.ts']) {
      expect(result.stdout).toContain(`create ${path}`)
    }
    expect(result.stdout).toContain(`update ${REGISTRY}`)
    expect((await readManifest(root)).jobs).toEqual([{ name: 'send-welcome' }])
  })

  it('g job rerun changes nothing and a second job extends the registry', async () => {
    const root = await withQueue()
    await kivo(root, 'g', 'job', 'send-welcome')

    const rerun = await kivo(root, 'g', 'job', 'send-welcome')
    expect(rerun.code).toBe(0)
    expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)

    const second = await kivo(root, 'g', 'job', 'order-paid')
    expect(second.code).toBe(0)
    expect(second.stdout).toContain(`update ${REGISTRY}`)
    expect((await readManifest(root)).jobs).toHaveLength(2)
  })

  it('g job --dry-run writes nothing', async () => {
    const root = await withQueue()

    const result = await kivo(root, 'g', 'job', 'send-welcome', '--dry-run')

    expect(result.code).toBe(0)
    expect(result.stdout).toContain('create src/jobs/send-welcome.job.ts')
    expect((await readManifest(root)).jobs).toEqual([])
  })

  it('g job rejects missing, invalid and extra names with exit 2', async () => {
    const root = await withQueue()

    expect((await kivo(root, 'g', 'job')).code).toBe(2)
    expect((await kivo(root, 'g', 'job', 'Send_Welcome')).code).toBe(2)
    expect((await kivo(root, 'g', 'job', 'a', 'b')).code).toBe(2)
  })

  it('g job rejects jobs that collide on the same identifier', async () => {
    const root = await withQueue()
    await kivo(root, 'g', 'job', 'a-1')

    expect((await kivo(root, 'g', 'job', 'a1')).code).toBe(2)
  })

  it('g job --json carries the changes', async () => {
    const root = await withQueue()

    const result = await kivo(root, 'g', 'job', 'send-welcome', '--json')

    expect(result.code).toBe(0)
    expect(result.json).toMatchObject({ ok: true, code: 0 })
  })

  it('an edited job survives add queue, another job and set runtime', async () => {
    const root = await withQueue()
    await kivo(root, 'g', 'job', 'send-welcome')
    const path = join(root, 'src/jobs/send-welcome.job.ts')
    const edited = `${await readFile(path, 'utf8')}\nexport const marker = 1\n`
    await writeFile(path, edited)

    const rerun = await kivo(root, 'add', 'queue', '--provider', 'memory')
    const other = await kivo(root, 'g', 'job', 'order-paid')
    const swapped = await kivo(
      root,
      'set',
      'runtime',
      runtime === 'node' ? 'cloudflare-workers' : 'node',
    )

    expect(rerun.code).toBe(0)
    expect(rerun.stdout).not.toContain('conflict')
    expect(other.code).toBe(0)
    expect(swapped.code).toBe(0)
    expect(await readFile(path, 'utf8')).toBe(edited)
    expect(await readFile(join(root, 'src/jobs/order-paid.job.ts'), 'utf8')).toBeTruthy()
  })
})

import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { promisify } from 'node:util'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { capabilities } from '../packages/cli/src/capabilities.js'
import type { Manifest } from '../packages/cli/src/manifest.js'
import { bullmqWorkerEntryFile } from '../packages/cli/src/queue-bullmq-templates.js'
import { renderManifestFiles } from '../packages/cli/src/render.js'
import { versions } from '../packages/cli/src/versions.js'
import { runCli } from './helpers/run-cli.js'
import { useTempDirs } from './helpers/temp-dir.js'

const run = promisify(execFile)
const makeTempDir = useTempDirs()
const biome = join(import.meta.dirname, '../node_modules/.bin/biome')

const PORT = 'src/shared/ports/queue.port.ts'
const MEMORY_ADAPTER = 'src/shared/adapters/memory-queue.adapter.ts'
const DISPATCH = 'src/shared/queue/dispatch.ts'
const ADAPTER = 'src/shared/adapters/bullmq-queue.adapter.ts'
const ADAPTER_TEST = 'src/shared/adapters/bullmq-queue.adapter.test.ts'
const CLIENT = 'src/shared/queue/client.ts'
const WORKER_RUNNER = 'src/shared/queue/worker.ts'
const WORKER_ENTRY = 'src/worker.ts'
const REGISTRY = 'src/jobs.generated.ts'
const CONFIG = 'src/config.ts'
const BULLMQ_ONLY_PATHS = [ADAPTER, ADAPTER_TEST, WORKER_RUNNER, WORKER_ENTRY]
const BULLMQ_PATHS = [...BULLMQ_ONLY_PATHS, CLIENT]

const manifestFor = (
  providers: { queue?: string; cache?: string } = { queue: 'bullmq' },
): Manifest => ({
  version: 1,
  runtime: 'node',
  validation: 'zod',
  modules: {},
  capabilities: {
    config: { provider: 'zod' },
    ...(providers.queue ? { queue: { provider: providers.queue } } : {}),
    ...(providers.cache ? { cache: { provider: providers.cache } } : {}),
  },
  jobs: [{ name: 'send-welcome' }],
  schedules: [],
  listeners: [],
  httpClients: [],
  websockets: [],
  mcpTools: [],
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
const manifestOf = async (root: string) =>
  JSON.parse(await readFile(join(root, '.kivo/manifest.json'), 'utf8'))
const nodeProject = async () => {
  const root = await makeProject('--runtime', 'node')
  await kivo(root, 'add', 'config', '--provider', 'zod')
  return root
}

const schema = z.object({ id: z.string() })

async function loadAdapter() {
  const dir = await makeTempDir()
  const files = renderManifestFiles(manifestFor())
  await mkdir(join(dir, 'ports'))
  await mkdir(join(dir, 'queue'))
  await mkdir(join(dir, 'adapters'))
  await writeFile(join(dir, 'ports/queue.port.ts'), files[PORT] as string)
  await writeFile(join(dir, 'queue/dispatch.ts'), files[DISPATCH] as string)
  await writeFile(join(dir, 'adapters/adapter.ts'), files[ADAPTER] as string)
  return (await import(join(dir, 'adapters/adapter.ts'))) as {
    DEFAULT_MAX_ATTEMPTS: number
    defaultJobOptions: { attempts: number }
    createBullmqQueue: (
      jobs: Record<string, { schema: z.ZodType; handler: (...args: never[]) => unknown }>,
      producer: { add: (name: string, data: unknown) => Promise<unknown> },
    ) => { enqueue(job: string, payload: unknown): Promise<void> }
    createJobProcessor: (
      jobs: Record<string, { schema: z.ZodType; handler: (...args: never[]) => unknown }>,
      scope: { env: object; enqueue(job: string, payload: unknown): Promise<void> },
    ) => (job: { name: string; data: unknown; attemptsMade: number }) => Promise<void>
    logJobFailure: (
      logger: { error: (message: string, fields?: Record<string, unknown>) => void },
      job: { name: string; attemptsMade: number; opts: { attempts?: number } } | undefined,
      error: Error,
    ) => void
  }
}

describe('queue bullmq capability', () => {
  it('is a node-only provider requiring config with bullmq and ioredis pinned', () => {
    const bullmq = capabilities.queue?.providers.bullmq

    expect(bullmq?.runtimes).toEqual(['node'])
    expect(bullmq?.requires?.capabilities).toEqual(['config'])
    expect(bullmq?.runtimeAlternative).toEqual({ 'cloudflare-workers': 'cloudflare-queues' })
    expect(bullmq?.dependencies).toEqual(
      expect.arrayContaining([
        `bullmq@${versions.bullmq}`,
        `ioredis@${versions.ioredis}`,
        `zod@${versions.zod}`,
      ]),
    )
  })

  it('renders the bullmq files next to the shared port, dispatch and registry', () => {
    const files = Object.keys(renderManifestFiles(manifestFor()))

    expect(files).toEqual(
      expect.arrayContaining([PORT, DISPATCH, REGISTRY, MEMORY_ADAPTER, ...BULLMQ_PATHS]),
    )
  })

  it('rendered files are byte-identical to biome format', async () => {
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
    const files = renderManifestFiles(manifestFor({ queue: 'bullmq', cache: 'redis' }))
    const paths: string[] = []
    for (const [index, path] of [...BULLMQ_PATHS, CONFIG].entries()) {
      const file = join(dir, `${index}.ts`)
      await writeFile(file, files[path] as string)
      paths.push(file)
    }

    await expect(run(biome, ['check', '--config-path', dir, ...paths])).resolves.toBeDefined()
  })

  it('shares one REDIS_URL config key with cache redis and validates it once', async () => {
    const dir = await makeTempDir()
    const files = renderManifestFiles(manifestFor({ queue: 'bullmq', cache: 'redis' }))
    await writeFile(join(dir, 'config.ts'), files[CONFIG] as string)
    await writeFile(join(dir, 'biome.json'), JSON.stringify({ linter: { enabled: true } }))
    const { getConfig } = (await import(join(dir, 'config.ts'))) as {
      getConfig: (env: Record<string, string>) => { redisUrl?: string }
    }

    expect(getConfig({}).redisUrl).toBeUndefined()
    expect(() => getConfig({ APP_ENV: 'production' })).toThrow(/REDIS_URL/)
    expect(getConfig({ REDIS_URL: 'redis://x:1' }).redisUrl).toBe('redis://x:1')
    await expect(
      run(biome, ['lint', '--config-path', dir, join(dir, 'config.ts')]),
    ).resolves.toBeDefined()
  })

  it('names the queue from QUEUE_NAME and requires it in production', async () => {
    const dir = await makeTempDir()
    const files = renderManifestFiles(manifestFor({ queue: 'bullmq' }))
    await writeFile(join(dir, 'config.ts'), files[CONFIG] as string)
    const { getConfig } = (await import(join(dir, 'config.ts'))) as {
      getConfig: (env: Record<string, string>) => { queueName: string }
    }

    expect(getConfig({}).queueName).toBe('jobs')
    expect(getConfig({ QUEUE_NAME: 'shop' }).queueName).toBe('shop')
    expect(() => getConfig({ QUEUE_NAME: 'a:b' })).toThrow(/QUEUE_NAME/)
    expect(() => getConfig({ APP_ENV: 'production', REDIS_URL: 'redis://x:1' })).toThrow(
      /QUEUE_NAME/,
    )
  })
})

describe('bullmq queue adapter', () => {
  it('defaults to three attempts', async () => {
    const { DEFAULT_MAX_ATTEMPTS, defaultJobOptions } = await loadAdapter()

    expect(DEFAULT_MAX_ATTEMPTS).toBe(3)
    expect(defaultJobOptions.attempts).toBe(3)
  })

  it('validates then hands the job to the producer', async () => {
    const { createBullmqQueue } = await loadAdapter()
    const producer = { add: vi.fn().mockResolvedValue(undefined) }
    const queue = createBullmqQueue({ greet: { schema, handler: vi.fn() } }, producer)

    await queue.enqueue('greet', { id: 'u1' })

    expect(producer.add).toHaveBeenCalledExactlyOnceWith('greet', { id: 'u1' })
  })

  it('rejects an invalid payload and an unknown job without producing', async () => {
    const { createBullmqQueue } = await loadAdapter()
    const producer = { add: vi.fn() }
    const queue = createBullmqQueue({ greet: { schema, handler: vi.fn() } }, producer)

    await expect(queue.enqueue('greet', { id: 1 })).rejects.toThrow()
    await expect(queue.enqueue('nope', {})).rejects.toThrow(/unknown job/)

    expect(producer.add).not.toHaveBeenCalled()
  })

  it('processes a job by name with the parsed payload, the env and the attempt', async () => {
    const { createJobProcessor } = await loadAdapter()
    const handler = vi.fn()
    const scope = { env: { APP_ENV: 'test' }, enqueue: vi.fn() }
    const process = createJobProcessor({ greet: { schema, handler } }, scope)

    await process({ name: 'greet', data: { id: 'u1' }, attemptsMade: 0 })
    await process({ name: 'greet', data: { id: 'u1' }, attemptsMade: 1 })

    expect(handler).toHaveBeenNthCalledWith(1, { id: 'u1' }, { ...scope, attempt: 1 })
    expect(handler).toHaveBeenNthCalledWith(2, { id: 'u1' }, { ...scope, attempt: 2 })
  })

  it('fails the job for an invalid payload or unknown name so the queue retries', async () => {
    const { createJobProcessor } = await loadAdapter()
    const handler = vi.fn()
    const process = createJobProcessor(
      { greet: { schema, handler } },
      { env: {}, enqueue: vi.fn() },
    )

    await expect(process({ name: 'greet', data: {}, attemptsMade: 0 })).rejects.toThrow()
    await expect(process({ name: 'nope', data: {}, attemptsMade: 0 })).rejects.toThrow(
      /unknown job/,
    )
    expect(handler).not.toHaveBeenCalled()
  })

  it('logs an attempt failure, then the final failure', async () => {
    const { logJobFailure } = await loadAdapter()
    const logger = { error: vi.fn() }
    const error = new Error('boom')

    logJobFailure(logger, { name: 'greet', attemptsMade: 1, opts: { attempts: 3 } }, error)
    logJobFailure(logger, { name: 'greet', attemptsMade: 3, opts: { attempts: 3 } }, error)

    expect(logger.error).toHaveBeenNthCalledWith(
      1,
      'job attempt failed',
      expect.objectContaining({ job: 'greet', attempt: 1, maxAttempts: 3, error }),
    )
    expect(logger.error).toHaveBeenNthCalledWith(
      2,
      'job failed',
      expect.objectContaining({ job: 'greet', attempt: 3, maxAttempts: 3, error }),
    )
  })

  it('logs a failure without a job', async () => {
    const { logJobFailure } = await loadAdapter()
    const logger = { error: vi.fn() }

    logJobFailure(logger, undefined, new Error('boom'))

    expect(logger.error).toHaveBeenCalledOnce()
  })
})

describe('bullmq worker entry', () => {
  async function stopTwice(closeMs: number, gapMs: number) {
    const script = join(await makeTempDir(), 'worker.mjs')
    const entry = stripTypeScriptTypes(bullmqWorkerEntryFile(true)).replace(/^import .*$/gm, '')
    await writeFile(
      script,
      `const keepAlive = setInterval(() => {}, 1000)
const startWorker = () => ({
  close: () => new Promise((resolve) => setTimeout(resolve, ${closeMs})).finally(() => clearInterval(keepAlive)),
})
const getTelemetry = () => ({ shutdown: async () => console.log('flushed') })
${entry}`,
    )
    const child = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout.on('data', (chunk: Buffer) => {
      output += chunk
    })
    child.stderr.on('data', (chunk: Buffer) => {
      output += chunk
    })
    const closed = once(child, 'close')
    await once(child.stdout, 'data')

    child.kill('SIGTERM')
    await setTimeout(gapMs)
    child.kill('SIGTERM')

    const [code] = await closed
    return { code, output }
  }

  it('flushes telemetry when the signal is forwarded twice', async () => {
    const { code, output } = await stopTwice(300, 50)

    expect(code, output).toBe(0)
    expect(output).toContain('flushed')
  })

  it('forces the exit when the signal is sent again later', async () => {
    const { code, output } = await stopTwice(5_000, 1_500)

    expect(code, output).toBe(1)
    expect(output).toContain('received again, forcing exit')
    expect(output).not.toContain('flushed')
  })
})

describe('kivo add queue --provider bullmq', () => {
  it('requires config', async () => {
    const root = await makeProject('--runtime', 'node')

    const result = await kivo(root, 'add', 'queue', '--provider', 'bullmq')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('queue requires config. Run: kivo add config --provider zod')
  })

  it('is not offered on workers', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'queue', '--provider', 'bullmq')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('not supported on runtime cloudflare-workers')
  })

  it('generates files and the config key, a no-op on rerun', async () => {
    const root = await nodeProject()

    const result = await kivo(root, 'add', 'queue', '--provider', 'bullmq')

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('added queue (bullmq)')
    expect(result.stdout).toContain(`update ${CONFIG}`)
    for (const path of [PORT, DISPATCH, REGISTRY, ...BULLMQ_PATHS]) {
      expect(await exists(root, path)).toBe(true)
    }
    expect((await manifestOf(root)).capabilities.queue).toEqual({ provider: 'bullmq' })
    const rerun = await kivo(root, 'add', 'queue', '--provider', 'bullmq')
    expect(rerun.code).toBe(0)
    expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)
  })

  it('prints the worker script hint', async () => {
    const root = await nodeProject()

    const result = await kivo(root, 'add', 'queue', '--provider', 'bullmq')

    expect(result.stdout + result.stderr).toContain('src/worker.ts')
  })

  it('swaps memory to bullmq and back through the plan, jobs untouched', async () => {
    const root = await nodeProject()
    await kivo(root, 'add', 'queue', '--provider', 'memory')
    await kivo(root, 'g', 'job', 'send-welcome')
    const job = await readFile(join(root, 'src/jobs/send-welcome.job.ts'), 'utf8')
    const registry = await readFile(join(root, REGISTRY), 'utf8')

    const swapped = await kivo(root, 'add', 'queue', '--provider', 'bullmq')

    expect(swapped.code, swapped.stderr).toBe(0)
    expect(swapped.stdout).toContain('swapped queue from memory to bullmq')
    for (const path of BULLMQ_PATHS) expect(await exists(root, path)).toBe(true)
    expect(await readFile(join(root, 'src/jobs/send-welcome.job.ts'), 'utf8')).toBe(job)
    expect(await readFile(join(root, REGISTRY), 'utf8')).toBe(registry)

    const back = await kivo(root, 'add', 'queue', '--provider', 'memory')
    expect(back.code, back.stderr).toBe(0)
    for (const path of BULLMQ_ONLY_PATHS) expect(await exists(root, path)).toBe(false)
    expect(await exists(root, MEMORY_ADAPTER)).toBe(true)
    expect(await readFile(join(root, 'src/jobs/send-welcome.job.ts'), 'utf8')).toBe(job)
    expect((await manifestOf(root)).capabilities.queue).toEqual({ provider: 'memory' })
  })

  it('g job works with bullmq', async () => {
    const root = await nodeProject()
    await kivo(root, 'add', 'queue', '--provider', 'bullmq')

    const result = await kivo(root, 'g', 'job', 'send-welcome')

    expect(result.code, result.stderr).toBe(0)
    expect((await manifestOf(root)).jobs).toEqual([{ name: 'send-welcome' }])
  })

  it('keeps one REDIS_URL key with cache redis installed in either order', async () => {
    const first = await nodeProject()
    await kivo(first, 'add', 'cache', '--provider', 'redis')
    const second = await nodeProject()
    await kivo(second, 'add', 'queue', '--provider', 'bullmq')

    const addQueue = await kivo(first, 'add', 'queue', '--provider', 'bullmq')
    const addCache = await kivo(second, 'add', 'cache', '--provider', 'redis')

    expect(addQueue.code, addQueue.stderr).toBe(0)
    expect(addCache.code, addCache.stderr).toBe(0)
  })

  it('set runtime workers points at cloudflare-queues', async () => {
    const root = await nodeProject()
    await kivo(root, 'add', 'queue', '--provider', 'bullmq')

    const result = await kivo(root, 'set', 'runtime', 'cloudflare-workers', '--dry-run')

    expect(result.stdout + result.stderr).toContain(
      'queue provider "bullmq" does not support cloudflare-workers. Switch with: kivo add queue --provider cloudflare-queues',
    )
  })
})

import { execFile } from 'node:child_process'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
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
const DISPATCH = 'src/shared/queue/dispatch.ts'
const CLIENT = 'src/shared/queue/client.ts'
const REGISTRY = 'src/jobs.generated.ts'
const MEMORY_ADAPTER = 'src/shared/adapters/memory-queue.adapter.ts'
const ADAPTER = 'src/shared/adapters/cloudflare-queue.adapter.ts'
const ADAPTER_TEST = 'src/shared/adapters/cloudflare-queue.adapter.test.ts'
const STATIC_PATHS = [PORT, DISPATCH, CLIENT, REGISTRY, ADAPTER, ADAPTER_TEST]

const manifestFor = (jobs: string[] = [], provider = 'cloudflare-queues'): Manifest => ({
  version: 1,
  runtime: 'cloudflare-workers',
  validation: 'zod',
  modules: {},
  capabilities: { config: { provider: 'zod' }, queue: { provider } },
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
const exists = (root: string, path: string) =>
  access(join(root, path)).then(
    () => true,
    () => false,
  )
const read = (root: string, path: string) => readFile(join(root, path), 'utf8')
const readManifest = async (root: string) => JSON.parse(await read(root, '.kivo/manifest.json'))

describe('queue cloudflare-queues capability', () => {
  const provider = capabilities.queue?.providers['cloudflare-queues']

  it('is a workers-only provider that requires config and suggests bullmq on node', () => {
    expect(provider?.runtimes).toEqual(['cloudflare-workers'])
    expect(provider?.requires?.capabilities).toEqual(['config'])
    expect(provider?.runtimeAlternative).toEqual({ node: 'bullmq' })
  })

  it('contributes the queue handler', () => {
    expect(provider?.entryHandlers?.(manifestFor()).map(({ handler }) => handler)).toEqual([
      'queue',
    ])
  })

  it('wires the queue handler into the managed handlers and the binding into config', () => {
    const files = renderManifestFiles(manifestFor())
    const memory = renderManifestFiles(manifestFor([], 'memory'))

    expect(files['src/handlers.generated.ts']).not.toBe(memory['src/handlers.generated.ts'])
    expect(files['src/config.ts']).not.toBe(memory['src/config.ts'])
  })

  it('renders the shared port, dispatch and registry plus the cloudflare adapter', () => {
    const files = renderManifestFiles(manifestFor())

    expect(Object.keys(files)).toEqual(expect.arrayContaining(STATIC_PATHS))
  })

  it.each([[[]], [['send-welcome', 'user', 'order-paid-in-full']]] as const)(
    'rendered files are byte-identical to biome format: %j',
    async (jobs) => {
      const dir = await makeTempDir()
      await writeFile(join(dir, 'biome.json'), biomeConfig)
      const all: Record<string, string> = Object.assign(
        {},
        renderManifestFiles(manifestFor([...jobs])),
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
    },
  )
})

type Message = {
  body: unknown
  attempts: number
  ack: ReturnType<typeof vi.fn>
  retry: ReturnType<typeof vi.fn>
}

const message = (body: unknown, attempts = 1): Message => ({
  body,
  attempts,
  ack: vi.fn(),
  retry: vi.fn(),
})

type Definition = {
  schema: z.ZodType
  handler: (payload: never, ctx: { enqueue: () => Promise<void> }) => void | Promise<void>
}

async function loadAdapter() {
  const dir = await makeTempDir()
  const files = renderManifestFiles(manifestFor())
  await mkdir(join(dir, 'ports'))
  await mkdir(join(dir, 'adapters'))
  await mkdir(join(dir, 'queue'))
  await writeFile(join(dir, 'ports/queue.port.ts'), files[PORT] as string)
  await writeFile(join(dir, 'queue/dispatch.ts'), files[DISPATCH] as string)
  await writeFile(join(dir, 'adapters/adapter.ts'), files[ADAPTER] as string)
  return (await import(join(dir, 'adapters/adapter.ts'))) as {
    createCloudflareQueue: (
      jobs: Record<string, Definition>,
      producer: { send: (message: unknown) => Promise<void> },
    ) => { enqueue(job: string, payload: unknown): Promise<void> }
    createQueueConsumer: (
      jobs: Record<string, Definition>,
      options?: unknown,
    ) => (batch: { messages: Message[] }, ctx: unknown) => Promise<void>
  }
}

describe('cloudflare queue adapter', () => {
  const schema = z.object({ id: z.string() })

  it('sends job and payload through the producer and validates first', async () => {
    const { createCloudflareQueue } = await loadAdapter()
    const producer = { send: vi.fn() }
    const queue = createCloudflareQueue({ greet: { schema, handler: vi.fn() } }, producer)

    await queue.enqueue('greet', { id: 'u1' })
    await expect(queue.enqueue('greet', { id: 1 })).rejects.toThrow()
    await expect(queue.enqueue('nope', {})).rejects.toThrow(/unknown job/)

    expect(producer.send).toHaveBeenCalledExactlyOnceWith({ job: 'greet', payload: { id: 'u1' } })
  })

  it('dispatches by job name, acks successes and retries failures per message', async () => {
    const { createQueueConsumer } = await loadAdapter()
    const logger = { error: vi.fn() }
    const scope = { env: { DB: 'binding' }, enqueue: vi.fn() }
    const handler = vi.fn()
    const consume = createQueueConsumer(
      {
        ok: { schema, handler },
        bad: { schema, handler: vi.fn().mockRejectedValue(new Error('failure')) },
      },
      { logger },
    )
    const good = message({ job: 'ok', payload: { id: 'u1' } })
    const failing = message({ job: 'bad', payload: { id: 'u2' } }, 2)

    await consume({ messages: [failing, good] }, scope)

    expect(handler).toHaveBeenCalledExactlyOnceWith({ id: 'u1' }, { ...scope, attempt: 1 })
    expect(good.ack).toHaveBeenCalledOnce()
    expect(good.retry).not.toHaveBeenCalled()
    expect(failing.ack).not.toHaveBeenCalled()
    expect(failing.retry).toHaveBeenCalledExactlyOnceWith({ delaySeconds: 4 })
    expect(logger.error).toHaveBeenCalledOnce()
  })

  it('acks invalid payloads and stray messages, retries unknown jobs', async () => {
    const { createQueueConsumer } = await loadAdapter()
    const logger = { error: vi.fn() }
    const consume = createQueueConsumer({ ok: { schema, handler: vi.fn() } }, { logger })
    const unknown = message({ job: 'nope', payload: {} })
    const invalid = message({ job: 'ok', payload: { id: 1 } })
    const stray = message('hello')

    await consume({ messages: [unknown, invalid, stray] }, { env: {}, enqueue: vi.fn() })

    expect(unknown.retry).toHaveBeenCalledOnce()
    expect(invalid.ack).toHaveBeenCalledOnce()
    expect(invalid.retry).not.toHaveBeenCalled()
    expect(stray.ack).toHaveBeenCalledOnce()
    expect(stray.retry).not.toHaveBeenCalled()
  })

  it('retries when the handler itself throws a ZodError', async () => {
    const { createQueueConsumer } = await loadAdapter()
    const handler = () => void z.object({ total: z.number() }).parse({ error: 'try later' })
    const consume = createQueueConsumer(
      { charge: { schema, handler } },
      { logger: { error: vi.fn() } },
    )
    const job = message({ job: 'charge', payload: { id: 'u1' } })

    await consume({ messages: [job] }, { env: {}, enqueue: vi.fn() })

    expect(job.retry).toHaveBeenCalledOnce()
    expect(job.ack).not.toHaveBeenCalled()
  })
})

describe('kivo add queue --provider cloudflare-queues', () => {
  it('requires config', async () => {
    const root = await makeProject()

    const result = await kivo(root, 'add', 'queue', '--provider', 'cloudflare-queues')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('queue requires config. Run: kivo add config --provider zod')
  })

  it('is not offered on node', async () => {
    const root = await makeProject('--runtime', 'node')
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'queue', '--provider', 'cloudflare-queues')

    expect(result.code).toBe(2)
    expect(result.stderr).toContain('not supported on runtime node')
  })

  it('generates files, records the capability and prints wrangler hints', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')

    const result = await kivo(root, 'add', 'queue', '--provider', 'cloudflare-queues')

    expect(result.code, result.stderr).toBe(0)
    expect(result.stdout).toContain('"queues"')
    expect(result.stdout).toContain('"producers"')
    expect(result.stdout).toContain('"consumers"')
    for (const path of STATIC_PATHS) expect(await exists(root, path)).toBe(true)
    expect((await readManifest(root)).capabilities.queue).toEqual({ provider: 'cloudflare-queues' })
    const rerun = await kivo(root, 'add', 'queue', '--provider', 'cloudflare-queues')
    expect(rerun.code).toBe(0)
    expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)
  })

  it('swaps memory to cloudflare-queues through the plan and back, keeping jobs', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')
    await kivo(root, 'add', 'queue', '--provider', 'memory')
    await kivo(root, 'g', 'job', 'send-welcome')
    const job = await read(root, 'src/jobs/send-welcome.job.ts')
    const registry = await read(root, REGISTRY)

    const swapped = await kivo(root, 'add', 'queue', '--provider', 'cloudflare-queues')

    expect(swapped.code, swapped.stderr).toBe(0)
    expect(swapped.stdout).toContain('swapped queue from memory to cloudflare-queues')
    expect(swapped.stdout).toContain(`update ${CLIENT}`)
    expect(swapped.stdout).toContain(`create ${ADAPTER}`)
    expect(await exists(root, MEMORY_ADAPTER)).toBe(true)
    expect(await read(root, 'src/jobs/send-welcome.job.ts')).toBe(job)
    expect(await read(root, REGISTRY)).toBe(registry)
    expect(swapped.stdout).toContain('update src/handlers.generated.ts')
    expect(swapped.stdout).toContain('update src/config.ts')

    const back = await kivo(root, 'add', 'queue', '--provider', 'memory')
    expect(back.code, back.stderr).toBe(0)
    expect(back.stdout).toContain(`delete ${ADAPTER}`)
    expect(await exists(root, ADAPTER)).toBe(false)
    expect(back.stdout).toContain('update src/handlers.generated.ts')
    expect(back.stdout).toContain('update src/config.ts')
    expect(await read(root, REGISTRY)).toBe(registry)
  })

  it('g job works on cloudflare-queues', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')
    await kivo(root, 'add', 'queue', '--provider', 'cloudflare-queues')

    const result = await kivo(root, 'g', 'job', 'send-welcome')

    expect(result.code, result.stderr).toBe(0)
    expect(await exists(root, 'src/jobs/send-welcome.job.ts')).toBe(true)
  })

  it('set runtime node warns and suggests bullmq', async () => {
    const root = await makeProject()
    await kivo(root, 'add', 'config', '--provider', 'zod')
    await kivo(root, 'add', 'queue', '--provider', 'cloudflare-queues')

    const result = await kivo(root, 'set', 'runtime', 'node', '--dry-run')

    expect(result.stderr + result.stdout).toContain(
      'queue provider "cloudflare-queues" does not support node. Switch with: kivo add queue --provider bullmq',
    )
  })
})

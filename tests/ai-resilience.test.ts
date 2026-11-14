import { execFile } from 'node:child_process'
import { access, mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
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

const PORT = 'src/shared/ports/language-model.port.ts'
const RETRY = 'src/shared/ai/retry.ts'
const CLIENT = 'src/shared/ai/client.ts'
const RESILIENCE_INDEX = 'src/shared/resilience/index.ts'

type Provider = 'anthropic' | 'workers-ai'

const manifestFor = (
  runtime: Manifest['runtime'],
  provider: Provider,
  resilience: boolean,
): Manifest => ({
  version: 1,
  runtime,
  validation: 'zod',
  modules: {},
  capabilities: {
    config: { provider: 'zod' },
    ai: { provider },
    ...(resilience ? { resilience: { provider: 'native' } } : {}),
  },
  jobs: [],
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
const providerOf = (name: string) => (name === 'ai' ? 'anthropic' : 'native')

type AiError = Error & { code: string }
type Model = {
  generateText(request: Record<string, unknown>): Promise<unknown>
  generateObject(schema: unknown, request: Record<string, unknown>): Promise<unknown>
  streamText(request: Record<string, unknown>): AsyncIterable<string>
}
type Api = {
  withAiRetry: (model: Model, options?: Record<string, unknown>) => Model
  AiError: new (code: string, message: string, details?: Record<string, unknown>) => AiError
}

async function loadRetry(): Promise<Api> {
  const dir = await makeTempDir()
  const files = renderManifestFiles(manifestFor('node', 'anthropic', true))
  await symlink(join(import.meta.dirname, '../node_modules'), join(dir, 'node_modules'))
  const paths = [PORT, RETRY, ...Object.keys(files).filter((path) => path.includes('resilience/'))]
  for (const path of paths) {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), files[path] as string)
  }
  const retry = (await import(join(dir, RETRY))) as Pick<Api, 'withAiRetry'>
  const port = (await import(join(dir, PORT))) as Pick<Api, 'AiError'>
  return { ...retry, ...port }
}

const fast = { baseDelayMs: 1, maxDelayMs: 5 }
const failure = (promise: Promise<unknown>) => promise.catch((caught: unknown) => caught)
const ask = { messages: [{ role: 'user', content: 'hi' }] }
const collect = async (stream: AsyncIterable<string>) => {
  const parts: string[] = []
  for await (const part of stream) parts.push(part)
  return parts
}

function scripted(errors: (AiError | undefined)[]) {
  let calls = 0
  const next = () => {
    const error = errors[calls++]
    if (error) throw error
  }
  const model: Model = {
    async generateText() {
      next()
      return { text: 'ok' }
    },
    async generateObject() {
      next()
      return { object: { ok: true } }
    },
    async *streamText() {
      next()
      yield 'a'
      yield 'b'
    },
  }
  return { model, calls: () => calls }
}

describe('ai + resilience wiring', () => {
  it.each([
    ['resilience then ai', ['resilience', 'ai']],
    ['ai then resilience', ['ai', 'resilience']],
  ] as const)('installs in either order: %s', async (_label, order) => {
    const root = await makeProject('--runtime', 'node')
    await kivo(root, 'add', 'config', '--provider', 'zod')
    for (const name of order) {
      const result = await kivo(root, 'add', name, '--provider', providerOf(name))
      expect(result.code, result.stderr).toBe(0)
    }

    for (const path of [RETRY, RESILIENCE_INDEX]) {
      expect(await exists(root, path), path).toBe(true)
    }
    const again = await kivo(root, 'add', 'ai', '--provider', 'anthropic')
    expect(again.code).toBe(0)
    expect(again.stdout).not.toMatch(/^(create|update|delete|conflict) /m)
  })

  it.each([
    ['anthropic', 'node'],
    ['workers-ai', 'cloudflare-workers'],
  ] as const)('both orders produce identical files (%s)', async (provider, runtime) => {
    const read = async (order: string[]) => {
      const root = await makeProject('--runtime', runtime)
      await kivo(root, 'add', 'config', '--provider', 'zod')
      for (const name of order) {
        await kivo(root, 'add', name, '--provider', name === 'ai' ? provider : 'native')
      }
      return Promise.all([RETRY, CLIENT].map((path) => readFile(join(root, path), 'utf8')))
    }

    expect(await read(['ai', 'resilience'])).toEqual(await read(['resilience', 'ai']))
  })

  it('reports a conflict instead of overwriting an edited client when resilience arrives', async () => {
    const root = await makeProject('--runtime', 'node')
    await kivo(root, 'add', 'config', '--provider', 'zod')
    await kivo(root, 'add', 'ai', '--provider', 'anthropic')
    const client = join(root, CLIENT)
    const edited = `${await readFile(client, 'utf8')}\nexport const mine = 1\n`
    await writeFile(client, edited)

    const result = await kivo(root, 'add', 'resilience', '--provider', 'native')

    expect(result.stdout).toContain(`conflict ${CLIENT}`)
    expect(await readFile(client, 'utf8')).toBe(edited)
  })

  it.each([
    ['node', 'anthropic'],
    ['cloudflare-workers', 'anthropic'],
    ['cloudflare-workers', 'workers-ai'],
  ] as const)('without resilience nothing references it (%s, %s)', (runtime, provider) => {
    const files = renderManifestFiles(manifestFor(runtime, provider, false))

    expect(Object.keys(files).some((path) => path.includes('resilience'))).toBe(false)
    expect(files[RETRY]).toBeUndefined()
    for (const [path, content] of Object.entries(files)) {
      if (path.includes('/ai/') || path.includes('language-model')) {
        expect(content, path).not.toMatch(/resilience|withAiRetry/)
      }
    }
  })

  it('renders byte-identical to biome format with resilience', async () => {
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
    for (const [runtime, provider] of [
      ['node', 'anthropic'],
      ['cloudflare-workers', 'anthropic'],
      ['cloudflare-workers', 'workers-ai'],
    ] as const) {
      const files = renderManifestFiles(manifestFor(runtime, provider, true))
      for (const [index, path] of [RETRY, CLIENT].entries()) {
        const file = join(dir, `${runtime}-${provider}-${index}.ts`)
        await writeFile(file, files[path] as string)
        paths.push(file)
      }
    }

    await expect(run(biome, ['check', '--config-path', dir, ...paths])).resolves.toBeDefined()
  })
})

describe('withAiRetry', () => {
  it.each(['rate_limited', 'overloaded'])('retries %s until success', async (code) => {
    const api = await loadRetry()
    const { model, calls } = scripted([
      new api.AiError(code, 'busy'),
      new api.AiError(code, 'busy'),
    ])

    const result = await api.withAiRetry(model, fast).generateText(ask)

    expect(result).toEqual({ text: 'ok' })
    expect(calls()).toBe(3)
  })

  it('retries generateObject too', async () => {
    const api = await loadRetry()
    const { model, calls } = scripted([new api.AiError('overloaded', 'busy')])

    const result = await api.withAiRetry(model, fast).generateObject({}, ask)

    expect(result).toEqual({ object: { ok: true } })
    expect(calls()).toBe(2)
  })

  it.each(['auth', 'invalid_output', 'timeout', 'aborted', 'provider'])(
    'fails fast on %s',
    async (code) => {
      const api = await loadRetry()
      const { model, calls } = scripted([new api.AiError(code, 'no'), undefined])

      const error = await failure(api.withAiRetry(model, fast).generateText(ask))

      expect(error).toMatchObject({ code })
      expect(calls()).toBe(1)
    },
  )

  it('fails fast on errors that are not AiError', async () => {
    const api = await loadRetry()
    let calls = 0
    const model: Model = {
      ...scripted([]).model,
      async generateText() {
        calls++
        throw new TypeError('bug')
      },
    }

    const error = await failure(api.withAiRetry(model, fast).generateText(ask))

    expect(error).toBeInstanceOf(TypeError)
    expect(calls).toBe(1)
  })

  it('gives up with the last error after maxAttempts', async () => {
    const api = await loadRetry()
    const busy = () => new api.AiError('rate_limited', 'busy')
    const { model, calls } = scripted([busy(), busy(), busy(), busy()])

    const error = await failure(
      api.withAiRetry(model, { ...fast, maxAttempts: 2 }).generateText(ask),
    )

    expect(error).toMatchObject({ code: 'rate_limited' })
    expect(calls()).toBe(2)
  })

  it('honours retry-after seconds, and gives up when it exceeds maxDelayMs', async () => {
    const api = await loadRetry()
    const waits: number[] = []
    const sleep = async (ms: number) => {
      waits.push(ms)
    }
    const limited = (retryAfter: string) =>
      new api.AiError('rate_limited', 'slow down', { retryAfter })

    const first = scripted([limited('2')])
    await api.withAiRetry(first.model, { ...fast, maxDelayMs: 5000, sleep }).generateText(ask)
    const second = scripted([limited('60')])
    const error = await failure(
      api.withAiRetry(second.model, { ...fast, maxDelayMs: 5000, sleep }).generateText(ask),
    )

    expect(waits).toEqual([2000])
    expect(error).toMatchObject({ code: 'rate_limited' })
    expect(second.calls()).toBe(1)
  })

  it('prefers retryAfterMs over retryAfter', async () => {
    const api = await loadRetry()
    const waits: number[] = []
    const sleep = async (ms: number) => {
      waits.push(ms)
    }
    const { model } = scripted([
      new api.AiError('rate_limited', 'slow down', { retryAfter: '2', retryAfterMs: 1500 }),
    ])

    await api.withAiRetry(model, { ...fast, maxDelayMs: 5000, sleep }).generateText(ask)

    expect(waits).toEqual([1500])
  })

  it('does not let callers widen the retryable codes', async () => {
    const api = await loadRetry()
    const { model, calls } = scripted([new api.AiError('auth', 'no'), undefined])

    const error = await failure(
      api.withAiRetry(model, { ...fast, shouldRetry: () => true }).generateText(ask),
    )

    expect(error).toMatchObject({ code: 'auth' })
    expect(calls()).toBe(1)
  })

  it('retries a stream that fails before the first token', async () => {
    const api = await loadRetry()
    const { model, calls } = scripted([new api.AiError('overloaded', 'busy')])

    const parts = await collect(api.withAiRetry(model, fast).streamText(ask))

    expect(parts).toEqual(['a', 'b'])
    expect(calls()).toBe(2)
  })

  it('never retries a stream after the first token', async () => {
    const api = await loadRetry()
    let calls = 0
    const model: Model = {
      ...scripted([]).model,
      async *streamText() {
        calls++
        yield 'a'
        throw new api.AiError('overloaded', 'dropped')
      },
    }
    const seen: string[] = []

    const error = await failure(
      (async () => {
        for await (const part of api.withAiRetry(model, fast).streamText(ask)) seen.push(part)
      })(),
    )

    expect(seen).toEqual(['a'])
    expect(error).toMatchObject({ code: 'overloaded' })
    expect(calls).toBe(1)
  })

  it('fails a stream fast on non-retryable errors before the first token', async () => {
    const api = await loadRetry()
    const { model, calls } = scripted([new api.AiError('auth', 'no')])

    const error = await failure(collect(api.withAiRetry(model, fast).streamText(ask)))

    expect(error).toMatchObject({ code: 'auth' })
    expect(calls()).toBe(1)
  })

  it('maps a caller abort to an aborted AiError without calling the model', async () => {
    const api = await loadRetry()
    const { model, calls } = scripted([])
    const controller = new AbortController()
    controller.abort()

    const error = await failure(
      api.withAiRetry(model, fast).generateText({ ...ask, signal: controller.signal }),
    )

    expect(error).toMatchObject({ code: 'aborted' })
    expect(calls()).toBe(0)
  })

  it('stops retrying when the caller aborts during backoff', async () => {
    const api = await loadRetry()
    const busy = () => new api.AiError('rate_limited', 'busy')
    const { model, calls } = scripted([busy(), busy(), busy()])
    const controller = new AbortController()

    const pending = failure(
      api
        .withAiRetry(model, { baseDelayMs: 1000, maxDelayMs: 10_000, random: () => 1 })
        .generateText({ ...ask, signal: controller.signal }),
    )
    setTimeout(() => controller.abort(), 20)

    expect(await pending).toMatchObject({ code: 'aborted' })
    expect(calls()).toBe(1)
  })
})

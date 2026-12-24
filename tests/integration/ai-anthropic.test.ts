import { execFile } from 'node:child_process'
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'
import { versions } from '../../packages/cli/src/versions.js'
import { runCli } from '../helpers/run-cli.js'
import { startFakeAnthropic } from './ai-anthropic-fixture.js'
import { freePort, startServer, stopServer, waitForHealth } from './full-stack-fixture.js'

const run = promisify(execFile)
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        (key === 'VITEST_MAX_WORKERS' || !key.startsWith('VITEST')) && !key.startsWith('NODE_ENV'),
    ),
  ),
  WRANGLER_SEND_METRICS: 'false',
  CI: '1',
}

const appTest = `/// <reference types="node" />
import { Hono } from 'hono'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { getConfig } from '../../config'
import { AiError } from '../ports/language-model.port'
import { getLanguageModel } from './client'
import { createFakeLanguageModel } from './fake-model'
import { streamTextSse } from './sse'
import { startFakeAnthropic } from '../../fake-anthropic'

let upstream: Awaited<ReturnType<typeof startFakeAnthropic>>
let config: Record<string, string>

beforeAll(async () => {
  upstream = await startFakeAnthropic()
  config = {
    ANTHROPIC_API_KEY: 'sk-int',
    ANTHROPIC_BASE_URL: upstream.url,
    AI_TIMEOUT_MS: '300',
  }
})

afterAll(async () => {
  await upstream.close()
})

const ask = (content: string) => ({ messages: [{ role: 'user' as const, content }] })
const failure = (promise: Promise<unknown>) => promise.catch((caught: unknown) => caught)
const collect = async (stream: AsyncIterable<string>) => {
  const parts: string[] = []
  for await (const part of stream) parts.push(part)
  return parts
}

describe('getLanguageModel against a fake anthropic endpoint', () => {
  it('reuses the model per env and sends the configured key', async () => {
    const model = getLanguageModel(config)

    expect(getLanguageModel(config)).toBe(model)
    await model.generateText(ask('hi'))
    expect(upstream.seen.at(-1)?.apiKey).toBe('sk-int')
  })

  it('generates text, objects and streams', async () => {
    const model = getLanguageModel(config)

    expect((await model.generateText(ask('hi'))).text).toBe('Hello')
    const { object } = await model.generateObject(z.object({ title: z.string() }), ask('plan'))
    expect(object).toEqual({ title: 'Plan' })
    expect(await collect(model.streamText(ask('hi')))).toEqual(['Hel', 'lo'])
  })

  it('rejects objects that fail the schema', async () => {
    const error = await failure(
      getLanguageModel(config).generateObject(z.object({ title: z.number() }), ask('plan')),
    )

    expect(error).toMatchObject({ code: 'invalid_output' })
  })

  it.each([
    ['rate-limit', 'rate_limited', 429],
    ['overloaded', 'overloaded', 529],
    ['unauthorized', 'auth', 401],
  ])('maps %s to %s', async (prompt, code, status) => {
    const model = getLanguageModel(config)

    const text = await failure(model.generateText(ask(prompt)))
    const streamed = await failure(collect(model.streamText(ask(prompt))))

    for (const error of [text, streamed]) {
      expect(error).toBeInstanceOf(AiError)
      expect(error).toMatchObject({ code, status })
    }
  })

  it('times out slow upstreams', async () => {
    const error = await failure(getLanguageModel(config).generateText(ask('slow')))

    expect(error).toMatchObject({ code: 'timeout' })
  })

  it('fails truncated and stalled streams instead of finishing them', async () => {
    const model = getLanguageModel(config)
    const app = new Hono()
    app.get('/chat', (c) =>
      streamTextSse(c, (signal) => model.streamText({ ...ask(c.req.query('q') ?? 'hi'), signal })),
    )

    expect(await failure(collect(model.streamText(ask('truncate'))))).toMatchObject({
      code: 'provider',
    })
    expect(await failure(collect(model.streamText(ask('stall'))))).toMatchObject({
      code: 'timeout',
    })
    for (const [q, code] of [
      ['truncate', 'provider'],
      ['stall', 'timeout'],
    ]) {
      const body = await (await app.request('/chat?q=' + q)).text()
      expect(body).toContain('event: error')
      expect(body).toContain(code)
      expect(body).not.toContain('event: done')
    }
  })

  it('streams over sse and reports failures as an error event', async () => {
    const model = getLanguageModel(config)
    const app = new Hono()
    app.get('/chat', (c) =>
      streamTextSse(c, (signal) =>
        model.streamText({ ...ask(c.req.query('q') ?? 'hi'), signal }),
      ),
    )

    const ok = await app.request('/chat')
    const failed = await app.request('/chat?q=rate-limit')

    expect(ok.headers.get('content-type')).toContain('text/event-stream')
    const okBody = await ok.text()
    expect(okBody).toContain('event: text')
    expect(okBody).toContain('"delta":"Hel"')
    expect(okBody).toContain('event: done')
    const failedBody = await failed.text()
    expect(failedBody).toContain('event: error')
    expect(failedBody).toContain('rate_limited')
  })

  it('requires the api key in production', () => {
    expect(() => getConfig({ APP_ENV: 'production' })).toThrow('ANTHROPIC_API_KEY')
    expect(getConfig({ APP_ENV: 'production', ANTHROPIC_API_KEY: 'sk' }).aiApiKey).toBe('sk')
    expect(getConfig({}).aiModel).toBeTruthy()
  })

  it('ships a fake model for use case tests', async () => {
    const { model, calls } = createFakeLanguageModel({ text: 'stub', deltas: ['a', 'b'] })

    expect((await model.generateText(ask('hi'))).text).toBe('stub')
    expect(await collect(model.streamText(ask('hi')))).toEqual(['a', 'b'])
    expect(calls).toHaveLength(2)
  })
})
`

const probeApp = `import { Hono } from 'hono'
import { z } from 'zod'
import { streamTextSse } from './shared/ai/sse'
import { AiError, type LanguageModel } from './shared/ports/language-model.port'

export const createProbeApp = (model: () => LanguageModel) => {
  const app = new Hono()
  app.get('/health', (c) => c.text('ok'))
  app.get('/text', async (c) => {
    try {
      const result = await model().generateText({
        messages: [{ role: 'user', content: c.req.query('q') ?? 'hi' }],
      })
      return c.json({ text: result.text })
    } catch (error) {
      return c.json({ code: error instanceof AiError ? error.code : 'unknown' }, 502)
    }
  })
  app.get('/object', async (c) => {
    const result = await model().generateObject(z.object({ title: z.string().min(1) }), {
      messages: [{ role: 'user', content: 'plan' }],
    })
    return c.json(result.object)
  })
  app.get('/stream', (c) =>
    streamTextSse(c, (signal) =>
      model().streamText({
        messages: [{ role: 'user', content: c.req.query('q') ?? 'hi' }],
        signal,
      }),
    ),
  )
  return app
}
`

const workersProbe = `import { createProbeApp } from './probe-app'
import { getLanguageModel } from './shared/ai/client'

export default {
  fetch(request: Request, env: Record<string, string>) {
    return createProbeApp(() => getLanguageModel(env)).fetch(request)
  },
}
`

const nodeProbe = `import { serve } from '@hono/node-server'
import { createProbeApp } from './probe-app'
import { getLanguageModel } from './shared/ai/client'

serve({
  fetch: createProbeApp(() => getLanguageModel()).fetch,
  port: Number(process.env.PORT),
  hostname: '127.0.0.1',
})
`

async function exerciseProbe(base: string) {
  const text = await fetch(`${base}/text`)
  expect(await text.json()).toEqual({ text: 'Hello' })

  expect(await (await fetch(`${base}/object`)).json()).toEqual({ title: 'Plan' })

  const stream = await fetch(`${base}/stream`)
  expect(stream.headers.get('content-type')).toContain('text/event-stream')
  const body = await stream.text()
  expect(body).toContain('"delta":"Hel"')
  expect(body).toContain('"delta":"lo"')
  expect(body).toContain('event: done')

  const limited = await fetch(`${base}/text?q=rate-limit`)
  expect(limited.status).toBe(502)
  expect(await limited.json()).toEqual({ code: 'rate_limited' })

  const failedStream = await (await fetch(`${base}/stream?q=overloaded`)).text()
  expect(failedStream).toContain('event: error')
  expect(failedStream).toContain('overloaded')
}

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')('ai anthropic (integration)', () => {
  const roots: string[] = []

  afterAll(async () => {
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
  })

  async function makeApp(flags: string[]) {
    const root = await mkdtemp(join(tmpdir(), 'kivo-ai-anthropic-'))
    roots.push(root)
    const created = await runCli(
      ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', ...flags],
      { cwd: root },
    )
    expect(created.code).toBe(0)
    const app = join(root, 'my-api')
    for (const args of [
      ['add', 'config', '--provider', 'zod'],
      ['add', 'ai', '--provider', 'anthropic'],
    ]) {
      const added = await runCli(['kivo', ...args], { cwd: app })
      expect(added.code, added.stderr).toBe(0)
    }
    const rerun = await runCli(['kivo', 'add', 'ai', '--provider', 'anthropic'], { cwd: app })
    expect(rerun.code).toBe(0)
    expect(rerun.stdout).not.toMatch(/^(create|update|delete) /m)
    await run(
      'npm',
      ['install', '--no-audit', '--no-fund', `@anthropic-ai/sdk@${versions.anthropicSdk}`],
      { cwd: app, env },
    )
    await run(
      'npm',
      ['install', '--no-audit', '--no-fund', '-D', `@types/node@${versions.nodeTypes}`],
      { cwd: app, env },
    )
    return app
  }

  const fail = (error: { stdout: string; stderr: string }) => {
    throw new Error(`${error.stdout}${error.stderr}`)
  }

  async function checkGenerated(app: string) {
    await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], { cwd: app, env }).catch(
      fail,
    )
    await run('npm', ['run', 'typecheck'], { cwd: app, env }).catch(fail)
    const tested = await run('npm', ['test'], { cwd: app, env }).catch(fail)
    expect(tested.stdout).not.toMatch(/\d+ failed/)
  }

  async function checkAgainstFakeUpstream(app: string) {
    await copyFile(
      join(import.meta.dirname, 'ai-anthropic-fixture.ts'),
      join(app, 'src/fake-anthropic.ts'),
    )
    await writeFile(join(app, 'src/shared/ai/fake-anthropic.test.ts'), appTest)
    await run('npm', ['run', 'typecheck'], { cwd: app, env }).catch(fail)
    const tested = await run('npm', ['test'], { cwd: app, env }).catch(fail)
    expect(tested.stdout).not.toMatch(/\d+ failed/)
  }

  it('node: generates, streams and maps errors against a fake anthropic endpoint', {
    timeout: 600_000,
  }, async () => {
    const app = await makeApp(['--runtime', 'node'])
    await checkGenerated(app)
    await checkAgainstFakeUpstream(app)

    const upstream = await startFakeAnthropic()
    await writeFile(join(app, 'src/probe-app.ts'), probeApp)
    await writeFile(join(app, 'src/probe-node.ts'), nodeProbe)
    const port = await freePort()
    const server = startServer(
      join(app, 'node_modules', '.bin', 'tsx'),
      ['src/probe-node.ts'],
      app,
      {
        ...env,
        PORT: String(port),
        ANTHROPIC_API_KEY: 'sk-int',
        ANTHROPIC_BASE_URL: upstream.url,
      },
    )
    try {
      const base = `http://127.0.0.1:${port}`
      await waitForHealth(base, server)
      await exerciseProbe(base)
    } finally {
      await stopServer(server)
      await upstream.close()
    }
  })

  it('workers: generates, streams and maps errors under wrangler dev', {
    timeout: 600_000,
  }, async () => {
    const app = await makeApp([])
    await checkGenerated(app)
    await checkAgainstFakeUpstream(app)

    const upstream = await startFakeAnthropic()
    await writeFile(join(app, 'src/probe-app.ts'), probeApp)
    await writeFile(join(app, 'src/probe.ts'), workersProbe)
    await writeFile(
      join(app, 'probe.wrangler.jsonc'),
      JSON.stringify({
        name: 'probe',
        main: 'src/probe.ts',
        compatibility_date: '2026-11-01',
        vars: { ANTHROPIC_API_KEY: 'sk-int', ANTHROPIC_BASE_URL: upstream.url },
      }),
    )
    const port = await freePort()
    const server = startServer(
      join(app, 'node_modules', '.bin', 'wrangler'),
      [
        'dev',
        '-c',
        'probe.wrangler.jsonc',
        '--ip',
        '127.0.0.1',
        '--port',
        String(port),
        '--inspector-port',
        String(await freePort()),
      ],
      app,
      env,
    )
    try {
      const base = `http://127.0.0.1:${port}`
      await waitForHealth(base, server)
      await exerciseProbe(base)
    } finally {
      await stopServer(server)
      await upstream.close()
    }
  })
})

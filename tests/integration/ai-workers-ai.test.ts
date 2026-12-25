import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { installDeps } from '../helpers/install-deps.js'
import { runCli } from '../helpers/run-cli.js'
import {
  freePort,
  type Server,
  startServer,
  stopServer,
  waitForHealth,
} from './full-stack-fixture.js'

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

const callSites = `import { z } from 'zod'
import { getLanguageModel } from './shared/ai/client'
import { createFakeLanguageModel } from './shared/ai/fake-model'

export const summarize = async (env: object, text: string) => {
  const model = getLanguageModel(env)
  const request = { messages: [{ role: 'user' as const, content: text }] }
  const { text: summary } = await model.generateText(request)
  const { object } = await model.generateObject(z.object({ title: z.string() }), request)
  const deltas: string[] = []
  for await (const delta of model.streamText(request)) deltas.push(delta)
  return { summary, title: object.title, deltas }
}

export const fakeSummarize = () => {
  const { model } = createFakeLanguageModel({ text: 'stub', object: { title: 't' } })
  return model.generateText({ messages: [{ role: 'user', content: 'hi' }] })
}
`

const configTest = `import { describe, expect, it } from 'vitest'
import { getConfig } from './config'

describe('workers ai config', () => {
  it('needs no api key in production and defaults the model', () => {
    expect(() => getConfig({ APP_ENV: 'production' })).not.toThrow()
    expect(getConfig({}).aiModel).toMatch(/^@cf\\//)
    expect(getConfig({ AI_MODEL: 'other' }).aiModel).toBe('other')
  })
})
`

const bindingCheck = `import { createLanguageModel } from './shared/adapters/workers-ai-language-model.adapter'

export const build = (env: CloudflareBindings) => createLanguageModel(env, { binding: env.AI })
`

const probeWorker = `import { Hono } from 'hono'
import { z } from 'zod'
import { createLanguageModel, type WorkersAiBinding } from './shared/adapters/workers-ai-language-model.adapter'
import { streamTextSse } from './shared/ai/sse'
import { AiError } from './shared/ports/language-model.port'

const sse = (events: string[]) => {
  const encoder = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const event of events) controller.enqueue(encoder.encode(event))
      controller.close()
    },
  })
}

const fakeBinding: WorkersAiBinding = {
  async run(_model, inputs) {
    const last = JSON.stringify(inputs.messages)
    if (last.includes('limit')) throw new Error('429 Too Many Requests')
    if (inputs.stream) {
      return sse([
        'data: {"response":"Hel"}\\n\\n',
        'data: {"response":"lo"}\\n\\n',
        'data: [DONE]\\n\\n',
      ])
    }
    if (inputs.response_format) return { response: { title: 'Plan' } }
    return { response: 'Hello', usage: { prompt_tokens: 1, completion_tokens: 2 } }
  },
}

const app = new Hono()
const model = () => createLanguageModel({ AI_MODEL: '@cf/meta/llama-3.3-70b-instruct-fp8-fast' }, { binding: fakeBinding })
const ask = (content: string) => ({ messages: [{ role: 'user' as const, content }] })

app.get('/health', (c) => c.text('ok'))
app.get('/text', async (c) => {
  try {
    return c.json({ text: (await model().generateText(ask(c.req.query('q') ?? 'hi'))).text })
  } catch (error) {
    return c.json({ code: error instanceof AiError ? error.code : 'unknown' }, 502)
  }
})
app.get('/object', async (c) => {
  const result = await model().generateObject(z.object({ title: z.string().min(1) }), ask('plan'))
  return c.json(result.object)
})
app.get('/stream', (c) =>
  streamTextSse(c, (signal) => model().streamText({ ...ask(c.req.query('q') ?? 'hi'), signal })),
)
app.get('/missing', async (c) => {
  try {
    await createLanguageModel({}).generateText(ask('hi'))
    return c.text('unexpected')
  } catch (error) {
    return c.json({ code: error instanceof AiError ? error.code : 'unknown' }, 502)
  }
})

export default { fetch: app.fetch }
`

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')('ai workers-ai (integration)', () => {
  let root: string | undefined
  let app: string
  let server: Server | undefined

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'kivo-ai-workers-ai-'))
    const created = await runCli(
      ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git'],
      { cwd: root },
    )
    expect(created.code).toBe(0)
    app = join(root, 'my-api')
    for (const [index, args] of [
      ['add', 'config', '--provider', 'zod'],
      ['add', 'ai', '--provider', 'anthropic'],
      ['add', 'ai', '--provider', 'workers-ai'],
    ].entries()) {
      if (index === 2) await writeFile(join(app, 'src', 'call-sites.ts'), callSites)
      const added = await runCli(['kivo', ...args], { cwd: app })
      expect(added.code, added.stderr).toBe(0)
    }
    await installDeps(app, { env })
  }, 300_000)

  afterAll(async () => {
    await stopServer(server)
    if (root) await rm(root, { recursive: true, force: true })
  })

  it('typechecks, lints and passes its generated tests', { timeout: 300_000 }, async () => {
    const wranglerPath = join(app, 'wrangler.jsonc')
    const wranglerConfig = JSON.parse(await readFile(wranglerPath, 'utf8'))
    wranglerConfig.ai = { binding: 'AI' }
    await writeFile(wranglerPath, `${JSON.stringify(wranglerConfig, null, 2)}\n`)
    await run('npm', ['run', 'cf-typegen'], { cwd: app, env })
    await writeFile(join(app, 'src', 'config-ai.test.ts'), configTest)
    await writeFile(join(app, 'src', 'ai-binding-check.ts'), bindingCheck)

    const fail = (error: { stdout: string; stderr: string }) => {
      throw new Error(`${error.stdout}${error.stderr}`)
    }
    await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], { cwd: app, env }).catch(
      fail,
    )
    await run('npm', ['run', 'typecheck'], { cwd: app, env }).catch(fail)
    const tested = await run('npm', ['test'], { cwd: app, env }).catch(fail)
    expect(tested.stdout).not.toMatch(/\d+ failed/)
  })

  it('generates, streams and maps errors in workerd with a fake binding', {
    timeout: 180_000,
  }, async () => {
    await writeFile(join(app, 'src', 'probe.ts'), probeWorker)
    await writeFile(
      join(app, 'probe.wrangler.jsonc'),
      JSON.stringify({
        name: 'probe',
        main: 'src/probe.ts',
        compatibility_date: '2026-11-01',
      }),
    )
    const port = await freePort()
    server = startServer(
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
    const base = `http://127.0.0.1:${port}`
    await waitForHealth(base, server)

    expect(await (await fetch(`${base}/text`)).json()).toEqual({ text: 'Hello' })
    expect(await (await fetch(`${base}/object`)).json()).toEqual({ title: 'Plan' })

    const stream = await fetch(`${base}/stream`)
    expect(stream.headers.get('content-type')).toContain('text/event-stream')
    const body = await stream.text()
    expect(body).toContain('"delta":"Hel"')
    expect(body).toContain('"delta":"lo"')
    expect(body).toContain('event: done')

    const limited = await fetch(`${base}/text?q=limit`)
    expect(limited.status).toBe(502)
    expect(await limited.json()).toEqual({ code: 'rate_limited' })

    const failedStream = await (await fetch(`${base}/stream?q=limit`)).text()
    expect(failedStream).toContain('event: error')
    expect(failedStream).toContain('rate_limited')

    expect(await (await fetch(`${base}/missing`)).json()).toEqual({ code: 'provider' })
  })
})

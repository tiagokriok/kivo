import { execFile } from 'node:child_process'
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, describe, expect, it } from 'vitest'
import { versions } from '../../packages/cli/src/versions.js'
import { installDeps } from '../helpers/install-deps.js'
import { runCli } from '../helpers/run-cli.js'
import { startFlakyAnthropic } from './ai-resilience-fixture.js'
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

const anthropicTest = `/// <reference types="node" />
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { startFlakyAnthropic } from '../../flaky-anthropic'
import { getLanguageModel } from './client'

let upstream: Awaited<ReturnType<typeof startFlakyAnthropic>>
let config: Record<string, string>

beforeAll(async () => {
  upstream = await startFlakyAnthropic()
  config = { ANTHROPIC_API_KEY: 'sk-int', ANTHROPIC_BASE_URL: upstream.url, AI_TIMEOUT_MS: '2000' }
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

describe('getLanguageModel with resilience against a flaky anthropic endpoint', () => {
  it('retries a 429 honouring retry-after, then succeeds', async () => {
    const started = performance.now()

    const result = await getLanguageModel(config).generateText(ask('limited'))

    expect(result.text).toBe('Hello')
    expect(upstream.hits('limited')).toBe(2)
    expect(performance.now() - started).toBeGreaterThanOrEqual(900)
  })

  it('prefers retry-after-ms over retry-after', async () => {
    const started = performance.now()

    const result = await getLanguageModel(config).generateText(ask('limited-ms'))

    expect(result.text).toBe('Hello')
    expect(upstream.hits('limited-ms')).toBe(2)
    expect(performance.now() - started).toBeGreaterThanOrEqual(900)
  })

  it('retries overloaded errors', async () => {
    const result = await getLanguageModel(config).generateText(ask('overloaded'))

    expect(result.text).toBe('Hello')
    expect(upstream.hits('overloaded')).toBe(3)
  })

  it('gives up after the attempts and surfaces rate_limited', async () => {
    const error = await failure(getLanguageModel(config).generateText(ask('always-limited')))

    expect(error).toMatchObject({ code: 'rate_limited', status: 429 })
    expect(upstream.hits('always-limited')).toBe(3)
  })

  it('fails fast on auth errors', async () => {
    const error = await failure(
      getLanguageModel(config).generateObject(z.object({}), ask('unauthorized')),
    )

    expect(error).toMatchObject({ code: 'auth' })
    expect(upstream.hits('unauthorized')).toBe(1)
  })

  it('does not retry a stream that already sent a token', async () => {
    const seen: string[] = []

    const error = await failure(
      (async () => {
        for await (const part of getLanguageModel(config).streamText(ask('drop'))) seen.push(part)
      })(),
    )

    expect(seen).toEqual(['Hel'])
    expect(error).toMatchObject({ code: 'provider' })
    expect(upstream.hits('drop')).toBe(1)
  })

  it('streams normally', async () => {
    expect(await collect(getLanguageModel(config).streamText(ask('hi')))).toEqual(['Hel', 'lo'])
  })
})
`

const workersAiTest = `import { describe, expect, it } from 'vitest'
import { getLanguageModel } from './client'

const ask = { messages: [{ role: 'user' as const, content: 'hi' }] }
const failure = (promise: Promise<unknown>) => promise.catch((caught: unknown) => caught)

const binding = (failures: string[]) => {
  let calls = 0
  return {
    calls: () => calls,
    env: {
      AI_TIMEOUT_MS: '2000',
      AI: {
        async run() {
          const next = failures[calls++]
          if (next) throw new Error(next)
          return { response: 'Hello', usage: { prompt_tokens: 1, completion_tokens: 1 } }
        },
      },
    },
  }
}

describe('getLanguageModel with resilience over a workers ai binding', () => {
  it('retries a rate limit and capacity errors, then succeeds', async () => {
    const fake = binding(['429: rate limit exceeded', '3040: capacity temporarily exceeded'])

    const result = await getLanguageModel(fake.env).generateText(ask)

    expect(result.text).toBe('Hello')
    expect(fake.calls()).toBe(3)
  })

  it('fails fast on other errors', async () => {
    const fake = binding(['401 unauthorized'])

    const error = await failure(getLanguageModel(fake.env).generateText(ask))

    expect(error).toMatchObject({ code: 'auth' })
    expect(fake.calls()).toBe(1)
  })
})
`

const probeApp = `import { Hono } from 'hono'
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

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')('ai + resilience (integration)', () => {
  const roots: string[] = []

  afterAll(async () => {
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
  })

  const fail = (error: { stdout: string; stderr: string }) => {
    throw new Error(`${error.stdout}${error.stderr}`)
  }

  async function makeApp(provider: string, order: string[], flags: string[]) {
    const root = await mkdtemp(join(tmpdir(), 'kivo-ai-resilience-'))
    roots.push(root)
    const created = await runCli(
      ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', ...flags],
      { cwd: root },
    )
    expect(created.code).toBe(0)
    const app = join(root, 'my-api')
    const config = await runCli(['kivo', 'add', 'config', '--provider', 'zod'], { cwd: app })
    expect(config.code, config.stderr).toBe(0)
    for (const name of order) {
      const added = await runCli(
        ['kivo', 'add', name, '--provider', name === 'ai' ? provider : 'native'],
        { cwd: app },
      )
      expect(added.code, added.stderr).toBe(0)
    }
    const rerun = await runCli(['kivo', 'add', 'ai', '--provider', provider], { cwd: app })
    expect(rerun.code).toBe(0)
    expect(rerun.stdout).not.toMatch(/^(create|update|delete|conflict) /m)
    await installDeps(app, { env })
    if (provider === 'anthropic') {
      await run(
        'npm',
        ['install', '--no-audit', '--no-fund', `@anthropic-ai/sdk@${versions.anthropicSdk}`],
        { cwd: app, env },
      )
    }
    await run(
      'npm',
      ['install', '--no-audit', '--no-fund', '-D', `@types/node@${versions.nodeTypes}`],
      { cwd: app, env },
    )
    return app
  }

  async function check(app: string) {
    await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '--write', '.'], {
      cwd: app,
      env,
    }).catch(fail)
    await run('npm', ['run', 'typecheck'], { cwd: app, env }).catch(fail)
    const tested = await run('npm', ['test'], { cwd: app, env }).catch(fail)
    expect(tested.stdout).not.toMatch(/\d+ failed/)
  }

  async function installFlakyAnthropic(app: string) {
    await copyFile(
      join(import.meta.dirname, 'ai-resilience-fixture.ts'),
      join(app, 'src/flaky-anthropic.ts'),
    )
    await writeFile(join(app, 'src/shared/ai/resilient.test.ts'), anthropicTest)
  }

  it('node: retries 429 then succeeds against a flaky anthropic endpoint', {
    timeout: 600_000,
  }, async () => {
    const app = await makeApp('anthropic', ['ai', 'resilience'], ['--runtime', 'node'])
    await installFlakyAnthropic(app)
    await check(app)
  })

  it('workers: retries overloaded then succeeds under wrangler dev', {
    timeout: 600_000,
  }, async () => {
    const app = await makeApp('anthropic', ['resilience', 'ai'], [])
    await installFlakyAnthropic(app)
    await check(app)

    const upstream = await startFlakyAnthropic()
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
      const ok = await fetch(`${base}/text?q=overloaded`)
      expect(ok.status).toBe(200)
      expect(await ok.json()).toEqual({ text: 'Hello' })
      expect(upstream.hits('overloaded')).toBe(3)
      const denied = await fetch(`${base}/text?q=unauthorized`)
      expect(denied.status).toBe(502)
      expect(await denied.json()).toEqual({ code: 'auth' })
      expect(upstream.hits('unauthorized')).toBe(1)
    } finally {
      await stopServer(server)
      await upstream.close()
    }
  })

  it('workers-ai: retries rate limit and capacity errors over the binding', {
    timeout: 600_000,
  }, async () => {
    const app = await makeApp('workers-ai', ['ai', 'resilience'], [])
    await writeFile(join(app, 'src/shared/ai/resilient.test.ts'), workersAiTest)
    await check(app)
  })
})

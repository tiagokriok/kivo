import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { versions } from '../../packages/cli/src/versions.js'
import { installDeps } from '../helpers/install-deps.js'
import { runCli } from '../helpers/run-cli.js'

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

const mailTest = `import { describe, expect, it } from 'vitest'
import { createMailer } from './shared/adapters/resend-mail.adapter'
import { MailError } from './shared/ports/mail.port'

type Call = { url: string; init: RequestInit }

const fakeResend = (respond: () => Response) => {
  const calls: Call[] = []
  const fetchStub: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} })
    return respond()
  }
  return { calls, fetchStub }
}

const env = { RESEND_API_KEY: 're_test', MAIL_FROM: 'Kivo <hello@example.com>' }

describe('mailer', () => {
  it('posts the message to Resend', async () => {
    const { calls, fetchStub } = fakeResend(() => Response.json({ id: 'email_1' }))

    const receipt = await createMailer(env, { fetch: fetchStub }).send({
      to: ['ada@example.com'],
      subject: 'Hi',
      html: '<p>Hi</p>',
      text: 'Hi',
    })

    expect(receipt).toEqual({ id: 'email_1' })
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('https://api.resend.com/emails')
    expect(calls[0]?.init.method).toBe('POST')
    expect(calls[0]?.init.headers).toMatchObject({ authorization: 'Bearer re_test' })
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      from: 'Kivo <hello@example.com>',
      to: ['ada@example.com'],
      subject: 'Hi',
      html: '<p>Hi</p>',
      text: 'Hi',
    })
  })

  it('uses the global fetch by default', async () => {
    const original = globalThis.fetch
    globalThis.fetch = (async () => Response.json({ id: 'email_2' })) as typeof fetch
    try {
      const receipt = await createMailer(env).send({ to: 'ada@example.com', subject: 'Hi', text: 'Hi' })
      expect(receipt).toEqual({ id: 'email_2' })
    } finally {
      globalThis.fetch = original
    }
  })

  it('surfaces Resend failures as MailError', async () => {
    const { fetchStub } = fakeResend(() =>
      Response.json(
        { statusCode: 422, name: 'validation_error', message: 'Invalid to field' },
        { status: 422 },
      ),
    )

    const error = await createMailer(env, { fetch: fetchStub })
      .send({ to: 'ada@example.com', subject: 'Hi', text: 'Hi' })
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(MailError)
    expect(error).toMatchObject({
      code: 'validation_error',
      status: 422,
      message: 'Invalid to field',
    })
  })

  it('surfaces network failures as MailError', async () => {
    const fetchStub: typeof fetch = async () => {
      throw new Error('boom')
    }

    const error = await createMailer(env, { fetch: fetchStub })
      .send({ to: 'ada@example.com', subject: 'Hi', text: 'Hi' })
      .catch((caught: unknown) => caught)

    expect(error).toMatchObject({ code: 'network_error', message: 'boom' })
  })

  it('rejects a message without html or text before calling Resend', async () => {
    const { calls, fetchStub } = fakeResend(() => Response.json({ id: 'x' }))

    const error = await createMailer(env, { fetch: fetchStub })
      .send({ to: 'ada@example.com', subject: 'Hi' })
      .catch((caught: unknown) => caught)

    expect(error).toMatchObject({ code: 'invalid_message' })
    expect(calls).toHaveLength(0)
  })

  it.each([
    { to: 'a@example.com, b@example.com' },
    { to: ['a@example.com', 'b@example.com; c@example.com'] },
    { to: 'ada@example.com\\r\\nbcc: x@example.com' },
    { to: 'ada@example.com', replyTo: 'x@example.com, y@example.com' },
    { to: 'ada@example.com', from: 'x@example.com, y@example.com' },
  ])('rejects recipient injection %j before calling Resend', async (extra) => {
    const { calls, fetchStub } = fakeResend(() => Response.json({ id: 'x' }))

    const error = await createMailer(env, { fetch: fetchStub })
      .send({ subject: 'Hi', text: 'Hi', ...extra })
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(MailError)
    expect(error).toMatchObject({ code: 'invalid_message' })
    expect(calls).toHaveLength(0)
  })

  it('rejects a MAIL_FROM that is not a single mailbox', () => {
    expect(() =>
      createMailer({ RESEND_API_KEY: 're_test', MAIL_FROM: 'a@example.com, b@example.com' }),
    ).toThrow(MailError)
    expect(() =>
      createMailer({ RESEND_API_KEY: 're_test', MAIL_FROM: 'a@example.com, b@example.com' }),
    ).toThrow('MAIL_FROM must be a single email address')
  })

  it('accepts named addresses and lists of single addresses', async () => {
    const { calls, fetchStub } = fakeResend(() => Response.json({ id: 'x' }))

    await createMailer(env, { fetch: fetchStub }).send({
      to: ['Ada <ada@example.com>', 'bob@example.com'],
      replyTo: 'Support <support@example.com>',
      from: 'Kivo <hello@example.com>',
      subject: 'Hi',
      text: 'Hi',
    })

    expect(calls).toHaveLength(1)
  })

  it('rejects an empty subject before calling Resend', async () => {
    const { calls, fetchStub } = fakeResend(() => Response.json({ id: 'x' }))

    const error = await createMailer(env, { fetch: fetchStub })
      .send({ to: 'ada@example.com', subject: '', text: 'Hi' })
      .catch((caught: unknown) => caught)

    expect(error).toMatchObject({ code: 'invalid_message' })
    expect(calls).toHaveLength(0)
  })

  it('sends reply_to when replyTo is given', async () => {
    const { calls, fetchStub } = fakeResend(() => Response.json({ id: 'email_3' }))

    await createMailer(env, { fetch: fetchStub }).send({
      to: 'ada@example.com',
      subject: 'Hi',
      text: 'Hi',
      replyTo: 'support@example.com',
    })

    expect(JSON.parse(String(calls[0]?.init.body))).toMatchObject({
      reply_to: 'support@example.com',
    })
  })

  it('builds without keys and fails on send with not_configured', async () => {
    const { calls, fetchStub } = fakeResend(() => Response.json({ id: 'x' }))
    const mailer = createMailer({}, { fetch: fetchStub })

    const error = await mailer
      .send({ to: 'ada@example.com', subject: 'Hi', text: 'Hi' })
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(MailError)
    expect(error).toMatchObject({ code: 'not_configured' })
    expect(calls).toHaveLength(0)
  })

  it('requires keys in production', () => {
    expect(() => createMailer({ APP_ENV: 'production' })).toThrow(/RESEND_API_KEY/)
  })
})
`

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')('v0.4 mail resend (integration)', () => {
  const roots: string[] = []

  afterAll(async () => {
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
  })

  describe.each(['cloudflare-workers', 'node'] as const)('%s', (runtime) => {
    let app: string

    beforeAll(async () => {
      const root = await mkdtemp(join(tmpdir(), `kivo-mail-${runtime}-`))
      roots.push(root)
      const created = await runCli(
        ['create-kivo', 'my-api', '--yes', '--skip-install', '--skip-git', '--runtime', runtime],
        { cwd: root },
      )
      expect(created.code).toBe(0)
      app = join(root, 'my-api')
      await installDeps(app, { env })
    }, 300_000)

    it('sends through a fake Resend endpoint stubbed on fetch', { timeout: 300_000 }, async () => {
      for (const args of [
        ['add', 'config', '--provider', 'zod'],
        ['add', 'mail', '--provider', 'resend'],
      ]) {
        const result = await runCli(['kivo', ...args], { cwd: app })
        expect(result.code, `${args.join(' ')}\n${result.stderr}`).toBe(0)
      }
      await run('npm', ['install', '--no-audit', '--no-fund', `zod@${versions.zod}`], {
        cwd: app,
        env,
      })
      await writeFile(join(app, 'src/mail.test.ts'), mailTest)
      await run(
        join(app, 'node_modules', '.bin', 'biome'),
        ['check', '--write', 'src/mail.test.ts'],
        {
          cwd: app,
          env,
        },
      )
      if (runtime === 'cloudflare-workers') {
        await run('npm', ['run', 'cf-typegen'], { cwd: app, env })
      }

      await run(join(app, 'node_modules', '.bin', 'biome'), ['check', '.'], { cwd: app, env })
      await run('npm', ['run', 'typecheck'], { cwd: app, env }).catch((error) => {
        throw new Error(`${error.stdout}${error.stderr}`)
      })
      const tested = await run('npm', ['test'], { cwd: app, env }).catch((error) => {
        throw new Error(`${error.stdout}${error.stderr}`)
      })
      expect(tested.stdout).not.toMatch(/\d+ failed/)
    })
  })
})

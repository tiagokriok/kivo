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

const mailTest = `import { createServer, type Server } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createMailer } from './shared/adapters/smtp-mail.adapter'
import { MailError } from './shared/ports/mail.port'

type Captured = { from: string[]; to: string[]; data: string }

const startSink = async () => {
  const captured: Captured[] = []
  const server: Server = createServer((socket) => {
    let buffer = ''
    let data: string | undefined
    let current: Captured = { from: [], to: [], data: '' }
    socket.write('220 sink ESMTP\\r\\n')
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      while (true) {
        if (data !== undefined) {
          const end = buffer.indexOf('\\r\\n.\\r\\n')
          if (end === -1) return
          current.data = buffer.slice(0, end)
          captured.push(current)
          current = { from: [], to: [], data: '' }
          data = undefined
          buffer = buffer.slice(end + 5)
          socket.write('250 queued\\r\\n')
          continue
        }
        const eol = buffer.indexOf('\\r\\n')
        if (eol === -1) return
        const line = buffer.slice(0, eol)
        buffer = buffer.slice(eol + 2)
        const verb = line.slice(0, 4).toUpperCase()
        if (verb === 'EHLO' || verb === 'HELO') socket.write('250 sink\\r\\n')
        else if (verb === 'MAIL') {
          current.from.push(line)
          socket.write('250 ok\\r\\n')
        } else if (verb === 'RCPT') {
          current.to.push(line)
          socket.write('250 ok\\r\\n')
        } else if (verb === 'DATA') {
          data = ''
          socket.write('354 go\\r\\n')
        } else if (verb === 'QUIT') {
          socket.end('221 bye\\r\\n')
        } else socket.write('250 ok\\r\\n')
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  return { captured, port, close: () => new Promise((resolve) => server.close(resolve)) }
}

describe('smtp mailer against a local sink', () => {
  let sink: Awaited<ReturnType<typeof startSink>>

  beforeAll(async () => {
    sink = await startSink()
  })

  afterAll(async () => {
    await sink.close()
  })

  const env = () => ({ SMTP_URL: \`smtp://127.0.0.1:\${sink.port}\`, MAIL_FROM: 'Kivo <hello@example.com>' })

  it('delivers the message through SMTP', async () => {
    const receipt = await createMailer(env()).send({
      to: ['ada@example.com', 'bob@example.com'],
      subject: 'Hi there',
      html: '<p>Hi</p>',
      text: 'Hi',
      replyTo: 'support@example.com',
    })

    expect(receipt.id).toMatch(/^<.+>$/)
    const message = sink.captured.at(-1)
    expect(message?.from[0]).toContain('hello@example.com')
    expect(message?.to).toHaveLength(2)
    expect(message?.data).toContain('Subject: Hi there')
    expect(message?.data).toContain('Reply-To: support@example.com')
    expect(message?.data).toContain('<p>Hi</p>')
  })

  it('lets a message override the sender', async () => {
    await createMailer(env()).send({
      to: 'ada@example.com',
      from: 'other@example.com',
      subject: 'Hi',
      text: 'Hi',
    })

    expect(sink.captured.at(-1)?.from[0]).toContain('other@example.com')
  })

  it('rejects an invalid message before connecting', async () => {
    const before = sink.captured.length

    const error = await createMailer(env())
      .send({ to: 'ada@example.com', subject: 'Hi' })
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(MailError)
    expect(error).toMatchObject({ code: 'invalid_message' })
    expect(sink.captured).toHaveLength(before)
  })

  it('surfaces connection failures as MailError', async () => {
    const error = await createMailer({
      SMTP_URL: 'smtp://127.0.0.1:1',
      MAIL_FROM: 'hello@example.com',
    })
      .send({ to: 'ada@example.com', subject: 'Hi', text: 'Hi' })
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(MailError)
    expect(error).toMatchObject({ code: expect.stringMatching(/^E[A-Z]+$/) })
  })

  it('builds without config and fails on send with not_configured', async () => {
    const error = await createMailer({})
      .send({ to: 'ada@example.com', subject: 'Hi', text: 'Hi' })
      .catch((caught: unknown) => caught)

    expect(error).toMatchObject({ code: 'not_configured' })
  })

  it('requires SMTP_URL in production', () => {
    expect(() => createMailer({ APP_ENV: 'production' })).toThrow(/SMTP_URL/)
  })
})
`

describe.skipIf(process.env.KIVO_SKIP_INTEGRATION === '1')('v0.4 mail smtp (integration)', () => {
  const roots: string[] = []

  afterAll(async () => {
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })))
  })

  describe('node', () => {
    const runtime = 'node'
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

    it('delivers through a local SMTP sink', { timeout: 300_000 }, async () => {
      for (const args of [
        ['add', 'config', '--provider', 'zod'],
        ['add', 'mail', '--provider', 'smtp'],
      ]) {
        const result = await runCli(['kivo', ...args], { cwd: app })
        expect(result.code, `${args.join(' ')}\n${result.stderr}`).toBe(0)
      }
      await run(
        'npm',
        [
          'install',
          '--no-audit',
          '--no-fund',
          `zod@${versions.zod}`,
          `nodemailer@${versions.nodemailer}`,
        ],
        {
          cwd: app,
          env,
        },
      )
      await writeFile(join(app, 'src/mail.test.ts'), mailTest)
      await run(
        join(app, 'node_modules', '.bin', 'biome'),
        ['check', '--write', 'src/mail.test.ts'],
        {
          cwd: app,
          env,
        },
      )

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

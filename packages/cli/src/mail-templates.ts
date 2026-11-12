import type { Manifest } from './manifest.js'

export const MAIL_PORT_PATH = 'src/shared/ports/mail.port.ts'
export const RESEND_MAIL_ADAPTER_PATH = 'src/shared/adapters/resend-mail.adapter.ts'
export const RESEND_MAIL_TEST_PATH = 'src/shared/adapters/resend-mail.adapter.test.ts'
export const MAIL_CLIENT_PATH = 'src/shared/mail/client.ts'

export const mailClientFile = (
  adapter: 'resend' | 'smtp',
  runtime: Manifest['runtime'],
) => `import { createMailer } from '../adapters/${adapter}-mail.adapter'
import type { Mailer } from '../ports/mail.port'

const mailers = new WeakMap<object, Mailer>()

export function getMailer(${
  runtime === 'node' ? 'env: NodeJS.ProcessEnv = process.env' : 'env: object'
}): Mailer {
  const cached = mailers.get(env)
  if (cached) return cached
  const mailer = createMailer(env)
  mailers.set(env, mailer)
  return mailer
}
`

export const mailProviderHints = () => [
  'mail: import getMailer from src/shared/mail/client (not the provider adapter) so swapping providers keeps your imports working',
]

export const mailPort = () => `export type MailMessage = {
  to: string | string[]
  subject: string
  html?: string
  text?: string
  from?: string
  replyTo?: string | string[]
}

export type MailReceipt = { id: string }

export type Mailer = {
  send(message: MailMessage): Promise<MailReceipt>
}

export class MailError extends Error {
  readonly code: string
  readonly status: number | undefined

  constructor(code: string, message: string, status?: number) {
    super(message)
    this.name = 'MailError'
    this.code = code
    this.status = status
  }
}
`

export const resendMailAdapter = (manifest: Manifest) => `import { z } from 'zod'
import { getConfig } from '../../config'
import { MailError, type Mailer, type MailMessage } from '../ports/mail.port'

const RESEND_URL = 'https://api.resend.com/emails'

const address = z.email()
const namedAddress = /^[^<>,;"\\r\\n]+<([^<>\\r\\n]+)>$/

const mailbox = z.string().refine(
  (value) => {
    const named = namedAddress.exec(value)
    return address.safeParse(named ? named[1]?.trim() : value).success
  },
  { message: 'must be a single email address' },
)

const messageSchema = z
  .object({
    to: z.union([mailbox, z.array(mailbox).min(1)]),
    subject: z.string().min(1),
    html: z.string().optional(),
    text: z.string().optional(),
    from: mailbox.optional(),
    replyTo: z.union([mailbox, z.array(mailbox).min(1)]).optional(),
  })
  .refine((message) => message.html !== undefined || message.text !== undefined, {
    message: 'html or text is required',
  })

const successSchema = z.object({ id: z.string() })
const failureSchema = z.object({ name: z.string().optional(), message: z.string().optional() })

export type ResendMailerOptions = {
  apiKey: string
  from: string
  fetch?: typeof fetch
}

export function createResendMailer(options: ResendMailerOptions): Mailer {
  const { apiKey, from, fetch: request = (...args) => fetch(...args) } = options
  if (!mailbox.safeParse(from).success) {
    throw new MailError('invalid_config', 'MAIL_FROM must be a single email address')
  }
  return {
    async send(message: MailMessage) {
      const parsed = messageSchema.safeParse(message)
      if (!parsed.success) {
        throw new MailError('invalid_message', parsed.error.issues.map((i) => i.message).join(', '))
      }
      let response: Response
      try {
        response = await request(RESEND_URL, {
          method: 'POST',
          headers: { authorization: \`Bearer \${apiKey}\`, 'content-type': 'application/json' },
          body: JSON.stringify({
            to: parsed.data.to,
            subject: parsed.data.subject,
            html: parsed.data.html,
            text: parsed.data.text,
            reply_to: parsed.data.replyTo,
            from: parsed.data.from ?? from,
          }),
        })
      } catch (error) {
        throw new MailError(
          'network_error',
          error instanceof Error ? error.message : 'fetch failed',
        )
      }
      const payload: unknown = await response.json().catch(() => undefined)
      if (!response.ok) {
        const failure = failureSchema.safeParse(payload)
        throw new MailError(
          failure.success ? (failure.data.name ?? 'resend_error') : 'resend_error',
          failure.success ? (failure.data.message ?? response.statusText) : response.statusText,
          response.status,
        )
      }
      const receipt = successSchema.safeParse(payload)
      if (!receipt.success) {
        throw new MailError('invalid_response', 'Resend response has no id', response.status)
      }
      return { id: receipt.data.id }
    },
  }
}

${
  manifest.runtime === 'node'
    ? `export function createMailer(
  env: NodeJS.ProcessEnv = process.env,
  options: { fetch?: typeof fetch } = {},
): Mailer {`
    : 'export function createMailer(env: object, options: { fetch?: typeof fetch } = {}): Mailer {'
}
  const { resendApiKey, mailFrom } = getConfig(env)
  if (!resendApiKey || !mailFrom) {
    return {
      async send() {
        throw new MailError(
          'not_configured',
          'RESEND_API_KEY and MAIL_FROM are required to send mail',
        )
      },
    }
  }
  return createResendMailer({ apiKey: resendApiKey, from: mailFrom, ...options })
}
`

export const mailConfigSchema = () => `
    RESEND_API_KEY: z.preprocess(blankToUndefined, z.string().optional()),
    MAIL_FROM: z.preprocess(blankToUndefined, z.string().optional()),`

export const mailConfigRefine = () => `
  .superRefine((env, ctx) => {
    if (env.APP_ENV !== 'production') return
    for (const key of ['RESEND_API_KEY', 'MAIL_FROM'] as const) {
      if (!env[key])
        ctx.addIssue({ code: 'custom', path: [key], message: 'required in production' })
    }
  })`

export const mailConfigMapping = () => `
    resendApiKey: env.RESEND_API_KEY,
    mailFrom: env.MAIL_FROM,`

export const resendMailTestFile = () => `import { describe, expect, it } from 'vitest'
import { MailError } from '../ports/mail.port'
import { createMailer } from './resend-mail.adapter'

const env = { RESEND_API_KEY: 're_test', MAIL_FROM: 'Kivo <hello@example.com>' }

const fakeResend = () => {
  const calls: { url: string; init: RequestInit }[] = []
  const fetchStub: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} })
    return Response.json({ id: 'email_1' })
  }
  return { calls, fetchStub }
}

const failure = (promise: Promise<unknown>) => promise.catch((caught: unknown) => caught)

describe('resend mailer', () => {
  it('sends through fetch', async () => {
    const { calls, fetchStub } = fakeResend()

    const receipt = await createMailer(env, { fetch: fetchStub }).send({
      to: ['Ada <ada@example.com>', 'bob@example.com'],
      subject: 'Hi',
      text: 'Hi',
      replyTo: 'support@example.com',
    })

    expect(receipt).toEqual({ id: 'email_1' })
    expect(calls).toHaveLength(1)
  })

  it.each([
    { to: 'a@example.com, b@example.com' },
    { to: ['a@example.com', 'b@example.com; c@example.com'] },
    { to: 'ada@example.com\\r\\nbcc: x@example.com' },
    { to: 'ada@example.com', replyTo: 'x@example.com, y@example.com' },
    { to: 'ada@example.com', from: 'x@example.com, y@example.com' },
  ])('rejects recipient injection %j', async (extra) => {
    const { calls, fetchStub } = fakeResend()

    const error = await failure(
      createMailer(env, { fetch: fetchStub }).send({ subject: 'Hi', text: 'Hi', ...extra }),
    )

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

  it('builds without config and fails on send with not_configured', async () => {
    const error = await failure(
      createMailer({}).send({ to: 'ada@example.com', subject: 'Hi', text: 'Hi' }),
    )

    expect(error).toMatchObject({ code: 'not_configured' })
  })
})
`

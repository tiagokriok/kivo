export const SMTP_MAIL_ADAPTER_PATH = 'src/shared/adapters/smtp-mail.adapter.ts'
export const SMTP_MAIL_TEST_PATH = 'src/shared/adapters/smtp-mail.adapter.test.ts'

export const smtpMailAdapter = () => `import { createTransport } from 'nodemailer'
import { z } from 'zod'
import { getConfig } from '../../config'
import { MailError, type Mailer, type MailMessage } from '../ports/mail.port'

const address = z.email()
const namedAddress = /^[^<>,;"\\r\\n]+<([^<>\\r\\n]+)>$/

const mailbox = z.string().refine(
  (value) => {
    const named = namedAddress.exec(value)
    return address.safeParse(named ? named[1]?.trim() : value).success
  },
  { message: 'must be a single email address' },
)

const recipient = mailbox

const messageSchema = z
  .object({
    to: z.union([recipient, z.array(recipient).min(1)]),
    subject: z.string().min(1),
    html: z.string().optional(),
    text: z.string().optional(),
    from: mailbox.optional(),
    replyTo: z.union([recipient, z.array(recipient).min(1)]).optional(),
  })
  .refine((message) => message.html !== undefined || message.text !== undefined, {
    message: 'html or text is required',
  })

const failureSchema = z.object({
  code: z.string().optional(),
  message: z.string().optional(),
  responseCode: z.number().optional(),
})

export type SmtpTransport = {
  sendMail(message: {
    from: string
    to: string | string[]
    subject: string
    html?: string
    text?: string
    replyTo?: string | string[]
  }): Promise<{ messageId: string }>
}

export type SmtpMailerOptions = {
  url: string
  from: string
  transport?: SmtpTransport
}

export function createSmtpMailer(options: SmtpMailerOptions): Mailer {
  const { url, from, transport = createTransport(url) } = options
  if (!mailbox.safeParse(from).success) {
    throw new MailError('invalid_config', 'MAIL_FROM must be a single email address')
  }
  return {
    async send(message: MailMessage) {
      const parsed = messageSchema.safeParse(message)
      if (!parsed.success) {
        throw new MailError('invalid_message', parsed.error.issues.map((i) => i.message).join(', '))
      }
      try {
        const info = await transport.sendMail({
          from: parsed.data.from ?? from,
          to: parsed.data.to,
          subject: parsed.data.subject,
          html: parsed.data.html,
          text: parsed.data.text,
          replyTo: parsed.data.replyTo,
        })
        return { id: info.messageId }
      } catch (error) {
        const failure = failureSchema.safeParse(error)
        throw new MailError(
          failure.success ? (failure.data.code ?? 'smtp_error') : 'smtp_error',
          failure.success ? (failure.data.message ?? 'smtp send failed') : 'smtp send failed',
          failure.success ? failure.data.responseCode : undefined,
        )
      }
    },
  }
}

export function createMailer(
  env: NodeJS.ProcessEnv = process.env,
  options: { transport?: SmtpTransport } = {},
): Mailer {
  const { smtpUrl, mailFrom } = getConfig(env)
  if (!smtpUrl || !mailFrom) {
    return {
      async send() {
        throw new MailError('not_configured', 'SMTP_URL and MAIL_FROM are required to send mail')
      },
    }
  }
  return createSmtpMailer({ url: smtpUrl, from: mailFrom, ...options })
}
`

export const smtpConfigSchema = () => `
    SMTP_URL: z.preprocess(blankToUndefined, z.string().optional()),
    MAIL_FROM: z.preprocess(blankToUndefined, z.string().optional()),`

export const smtpConfigRefine = () => `
  .superRefine((env, ctx) => {
    if (env.APP_ENV !== 'production') return
    for (const key of ['SMTP_URL', 'MAIL_FROM'] as const) {
      if (!env[key])
        ctx.addIssue({ code: 'custom', path: [key], message: 'required in production' })
    }
  })`

export const smtpConfigMapping = () => `
    smtpUrl: env.SMTP_URL,
    mailFrom: env.MAIL_FROM,`

export const smtpMailTestFile = () => `import { describe, expect, it } from 'vitest'
import { MailError } from '../ports/mail.port'
import { createMailer, type SmtpTransport } from './smtp-mail.adapter'

type Sent = Parameters<SmtpTransport['sendMail']>[0]

const fakeTransport = () => {
  const sent: Sent[] = []
  const transport: SmtpTransport = {
    async sendMail(message) {
      sent.push(message)
      return { messageId: '<id-1@example.com>' }
    },
  }
  return { sent, transport }
}

const env = { SMTP_URL: 'smtp://localhost:1025', MAIL_FROM: 'Kivo <hello@example.com>' }

const failure = (promise: Promise<unknown>) => promise.catch((caught: unknown) => caught)

describe('smtp mailer', () => {
  it('sends through the transport', async () => {
    const { sent, transport } = fakeTransport()

    const receipt = await createMailer(env, { transport }).send({
      to: ['ada@example.com'],
      subject: 'Hi',
      text: 'Hi',
      replyTo: 'support@example.com',
    })

    expect(receipt).toEqual({ id: '<id-1@example.com>' })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      from: 'Kivo <hello@example.com>',
      to: ['ada@example.com'],
      subject: 'Hi',
      replyTo: 'support@example.com',
    })
  })

  it('rejects an invalid message before sending', async () => {
    const { sent, transport } = fakeTransport()

    const error = await failure(
      createMailer(env, { transport }).send({ to: 'ada@example.com', subject: 'Hi' }),
    )

    expect(error).toBeInstanceOf(MailError)
    expect(error).toMatchObject({ code: 'invalid_message' })
    expect(sent).toHaveLength(0)
  })

  it.each([
    { to: 'a@example.com, b@example.com' },
    { to: ['a@example.com', 'b@example.com; c@example.com'] },
    { to: 'ada@example.com', replyTo: 'x@example.com, y@example.com' },
    { to: 'ada@example.com', from: 'x@example.com, y@example.com' },
  ])('rejects recipient injection %j', async (extra) => {
    const { sent, transport } = fakeTransport()

    const error = await failure(
      createMailer(env, { transport }).send({ subject: 'Hi', text: 'Hi', ...extra }),
    )

    expect(error).toMatchObject({ code: 'invalid_message' })
    expect(sent).toHaveLength(0)
  })

  it('builds without config and fails on send with not_configured', async () => {
    const error = await failure(
      createMailer({}).send({ to: 'ada@example.com', subject: 'Hi', text: 'Hi' }),
    )

    expect(error).toBeInstanceOf(MailError)
    expect(error).toMatchObject({ code: 'not_configured' })
  })
})
`

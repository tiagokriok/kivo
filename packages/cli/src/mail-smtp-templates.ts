export const SMTP_MAIL_ADAPTER_PATH = 'src/shared/adapters/smtp-mail.adapter.ts'

export const smtpMailAdapter = () => `import { createTransport } from 'nodemailer'
import { z } from 'zod'
import { getConfig } from '../../config'
import { MailError, type Mailer, type MailMessage } from '../ports/mail.port'

const recipient = z.string().min(1)

const messageSchema = z
  .object({
    to: z.union([recipient, z.array(recipient).min(1)]),
    subject: z.string().min(1),
    html: z.string().optional(),
    text: z.string().optional(),
    from: z.string().min(1).optional(),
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

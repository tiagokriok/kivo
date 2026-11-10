import type { Manifest } from './manifest.js'

export const MAIL_PORT_PATH = 'src/shared/ports/mail.port.ts'
export const RESEND_MAIL_ADAPTER_PATH = 'src/shared/adapters/resend-mail.adapter.ts'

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

const successSchema = z.object({ id: z.string() })
const failureSchema = z.object({ name: z.string().optional(), message: z.string().optional() })

export type ResendMailerOptions = {
  apiKey: string
  from: string
  fetch?: typeof fetch
}

export function createResendMailer(options: ResendMailerOptions): Mailer {
  const { apiKey, from, fetch: request = (...args) => fetch(...args) } = options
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

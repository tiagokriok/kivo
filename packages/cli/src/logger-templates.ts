export const LOGGER_PORT_PATH = 'src/shared/ports/logger.port.ts'
export const LOGGER_ADAPTER_PATH = 'src/shared/adapters/console-logger.adapter.ts'
export const PINO_LOGGER_ADAPTER_PATH = 'src/shared/adapters/pino-logger.adapter.ts'
export const LOGGER_MIDDLEWARE_PATH = 'src/shared/middleware/logger.middleware.ts'

export const loggerPortFile =
  (): string => `export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export type LogFields = Record<string, unknown>

export type LogMethod = (message: string, fields?: LogFields) => void

export type Logger = Record<LogLevel, LogMethod>
`

export const loggerMiddlewareFile = (): string => `import type { MiddlewareHandler } from 'hono'
import type { Logger } from '../ports/logger.port'

export function requestLogger(logger: Logger): MiddlewareHandler {
  return async (c, next) => {
    const start = performance.now()
    await next()
    logger.info('request', {
      method: c.req.method,
      path: c.req.path,
      status: c.res.status,
      durationMs: Math.round(performance.now() - start),
    })
  }
}
`

export const consoleLoggerAdapterFile =
  (): string => `import type { LogFields, Logger, LogLevel } from '../ports/logger.port'

function replacer(_key: string, value: unknown): unknown {
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack }
  }
  return typeof value === 'bigint' ? value.toString() : value
}

function serialize(level: LogLevel, message: string, fields?: LogFields): string {
  const time = new Date().toISOString()
  try {
    return JSON.stringify({ ...fields, level, message, time }, replacer)
  } catch {
    return JSON.stringify({ level, message, time, fieldsError: 'unserializable' })
  }
}

export function createConsoleLogger(): Logger {
  const write = (level: LogLevel) => (message: string, fields?: LogFields) => {
    console[level](serialize(level, message, fields))
  }
  return { debug: write('debug'), info: write('info'), warn: write('warn'), error: write('error') }
}
`

export const pinoLoggerAdapterFile =
  (): string => `import pino, { type DestinationStream } from 'pino'
import type { LogFields, Logger, LogLevel } from '../ports/logger.port'

export function createPinoLogger(destination?: DestinationStream): Logger {
  const instance = pino(
    {
      level: process.env.LOG_LEVEL ?? 'info',
      messageKey: 'message',
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: { level: (label) => ({ level: label }) },
      serializers: { err: pino.stdSerializers.err, error: pino.stdSerializers.err },
    },
    destination,
  )
  const write = (level: LogLevel) => (message: string, fields?: LogFields) => {
    instance[level](fields ?? {}, message)
  }
  return { debug: write('debug'), info: write('info'), warn: write('warn'), error: write('error') }
}
`

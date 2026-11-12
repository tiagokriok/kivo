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

export const consoleLoggerAdapterFile = (
  traced = false,
): string => `import type { LogFields, Logger, LogLevel } from '../ports/logger.port'${traced ? "\nimport { traceFields } from '../telemetry/log-context'" : ''}

function replacer(_key: string, value: unknown): unknown {
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack }
  }
  return typeof value === 'bigint' ? value.toString() : value
}

function serialize(level: LogLevel, message: string, fields?: LogFields): string {
  const time = new Date().toISOString()
  try {
    return JSON.stringify({ ...fields, ${traced ? '...traceFields(), ' : ''}level, message, time }, replacer)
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

export const pinoLoggerAdapterFile = (
  traced = false,
): string => `import pino, { type DestinationStream } from 'pino'
import type { LogFields, Logger, LogLevel } from '../ports/logger.port'${traced ? "\nimport { traceFields } from '../telemetry/log-context'" : ''}

const LEVELS: LogLevel[] = ['debug', 'info', 'warn', 'error']
const RESERVED_KEYS = new Set(['level', 'time', 'message'])
const STD_SERIALIZED_KEYS = new Set(['err', 'error'])

function resolveLevel(value: string | undefined): LogLevel {
  const normalized = value?.trim().toLowerCase()
  return LEVELS.find((level) => level === normalized) ?? 'info'
}

function isPlainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function normalize(value: unknown, ancestors: object[] = []): unknown {
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack }
  }
  if (typeof value === 'bigint') return value.toString()
  if (typeof value !== 'object' || value === null) return value
  if (ancestors.includes(value)) return '[Circular]'
  if (!Array.isArray(value) && !isPlainObject(value)) return value
  const path = [...ancestors, value]
  if (Array.isArray(value)) return value.map((item) => normalize(item, path))
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, normalize(item, path)]),
  )
}

function normalizeFields(fields: LogFields | undefined): LogFields {
  return Object.fromEntries(
    Object.entries(fields ?? {})
      .filter(([key]) => !RESERVED_KEYS.has(key))
      .map(([key, value]) => [key, STD_SERIALIZED_KEYS.has(key) ? value : normalize(value, [])]),
  )
}

export function createPinoLogger(destination?: DestinationStream): Logger {
  const instance = pino(
    {
      level: resolveLevel(process.env.LOG_LEVEL),
      messageKey: 'message',
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: { level: (label) => ({ level: label }) },
      serializers: { err: pino.stdSerializers.err, error: pino.stdSerializers.err },
    },
    destination,
  )
  const write = (level: LogLevel) => (message: string, fields?: LogFields) => {
    instance[level](${traced ? '{ ...normalizeFields(fields), ...traceFields() }' : 'normalizeFields(fields)'}, message)
  }
  return { debug: write('debug'), info: write('info'), warn: write('warn'), error: write('error') }
}
`

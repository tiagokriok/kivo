export const LOGGER_PORT_PATH = 'src/shared/ports/logger.port.ts'
export const LOGGER_ADAPTER_PATH = 'src/shared/adapters/console-logger.adapter.ts'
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

export function createConsoleLogger(): Logger {
  const write = (level: LogLevel) => (message: string, fields?: LogFields) => {
    console[level](JSON.stringify({ ...fields, level, message, time: new Date().toISOString() }))
  }
  return { debug: write('debug'), info: write('info'), warn: write('warn'), error: write('error') }
}
`

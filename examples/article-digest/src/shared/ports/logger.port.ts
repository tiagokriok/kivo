export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export type LogFields = Record<string, unknown>

export type LogMethod = (message: string, fields?: LogFields) => void

export type Logger = Record<LogLevel, LogMethod>

import type { LogFields, Logger, LogLevel } from '../ports/logger.port'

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

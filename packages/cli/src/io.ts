import type { Readable } from 'node:stream'

export type CliWriter = { write(chunk: string): unknown }

export type CliIo = {
  cwd: string
  isTTY: boolean
  stdin?: Readable
  stdout: CliWriter
  stderr: CliWriter
}

export const ExitCode = {
  ok: 0,
  unexpected: 1,
  usage: 2,
  conflict: 3,
} as const

export class UsageError extends Error {}

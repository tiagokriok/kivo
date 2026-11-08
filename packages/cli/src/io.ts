import type { Readable } from 'node:stream'

export type CliWriter = { write(chunk: string): unknown }

export type ExecResult = { code: number; stdout: string }

export type Exec = (
  cmd: string,
  args: string[],
  options: { cwd: string; inherit?: boolean },
) => Promise<ExecResult>

export type CliIo = {
  cwd: string
  isTTY: boolean
  stdin?: Readable
  stdout: CliWriter
  stderr: CliWriter
  env?: Record<string, string | undefined>
  exec?: Exec
}

export const ExitCode = {
  ok: 0,
  unexpected: 1,
  usage: 2,
  conflict: 3,
} as const

export class UsageError extends Error {}

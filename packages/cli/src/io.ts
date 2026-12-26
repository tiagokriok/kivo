import type { Readable } from 'node:stream'

import type { CapabilityRegistry } from './capabilities.js'
import type { Releases } from './releases.js'

export type CliWriter = { write(chunk: string): unknown }

export type ExecResult = { code: number; stdout: string }

export type Exec = (
  cmd: string,
  args: string[],
  options: { cwd: string; inherit?: boolean; quiet?: boolean; input?: string },
) => Promise<ExecResult>

export type Fs = {
  readFile(path: string): Promise<string>
  writeFile(path: string, contents: string): Promise<void>
  rename(from: string, to: string): Promise<void>
  unlink(path: string): Promise<void>
}

export type CliIo = {
  cwd: string
  isTTY: boolean
  stdin?: Readable
  stdout: CliWriter
  stderr: CliWriter
  env?: Record<string, string | undefined>
  exec?: Exec
  fs?: Partial<Fs>
  capabilities?: CapabilityRegistry
  releases?: Releases
}

export const ExitCode = {
  ok: 0,
  unexpected: 1,
  usage: 2,
  conflict: 3,
  verify: 5,
  drift: 4,
} as const

export class UsageError extends Error {}

export class DriftError extends Error {}

export class DependencyConflictError extends Error {}

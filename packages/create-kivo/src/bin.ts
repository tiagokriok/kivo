#!/usr/bin/env node
import { createMain, realExec } from '@tiagokriok/kivo'

process.exitCode = await createMain(process.argv.slice(2), {
  cwd: process.cwd(),
  isTTY: Boolean(process.stdin.isTTY),
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  env: process.env,
  exec: realExec,
})

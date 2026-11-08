#!/usr/bin/env node
import { realExec } from '@tiagokriok/kivo'
import { main } from './main.js'

process.exitCode = await main(process.argv.slice(2), {
  cwd: process.cwd(),
  isTTY: Boolean(process.stdin.isTTY),
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  env: process.env,
  exec: realExec,
})

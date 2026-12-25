import { CircuitOpenError } from './errors'

export type RetryOptions = {
  maxAttempts?: number
  baseDelayMs?: number
  maxDelayMs?: number
  factor?: number
  deadlineMs?: number
  shouldRetry?: (error: unknown, attempt: number) => boolean
  signal?: AbortSignal
  now?: () => number
  random?: () => number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })

export const isRetryable = (error: unknown) => !(error instanceof CircuitOpenError)

export function readRetryAfter(error: unknown, now: number): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const { retryAfterMs, retryAfter } = error as { retryAfterMs?: unknown; retryAfter?: unknown }
  if (typeof retryAfterMs === 'number' && retryAfterMs >= 0) return retryAfterMs
  if (typeof retryAfter === 'number' && retryAfter >= 0) return retryAfter * 1000
  if (typeof retryAfter !== 'string') return undefined
  if (/^\d+$/.test(retryAfter)) return Number(retryAfter) * 1000
  const date = Date.parse(retryAfter)
  return Number.isNaN(date) ? undefined : Math.max(0, date - now)
}

export async function retry<T>(
  fn: (attempt: number) => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const {
    maxAttempts = 3,
    baseDelayMs = 100,
    maxDelayMs = 10_000,
    factor = 2,
    deadlineMs,
    shouldRetry = isRetryable,
    signal,
    now = Date.now,
    random = Math.random,
    sleep: wait = sleep,
  } = options
  const startedAt = now()
  for (let attempt = 1; ; attempt++) {
    signal?.throwIfAborted()
    try {
      return await fn(attempt)
    } catch (error) {
      if (attempt >= maxAttempts || !shouldRetry(error, attempt)) throw error
      const backoff = random() * Math.min(maxDelayMs, baseDelayMs * factor ** (attempt - 1))
      const serverDelay = readRetryAfter(error, now()) ?? 0
      if (serverDelay > maxDelayMs) throw error
      const delay = Math.max(backoff, serverDelay)
      if (deadlineMs !== undefined && now() - startedAt + delay >= deadlineMs) throw error
      await wait(delay, signal)
    }
  }
}

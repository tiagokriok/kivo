import { TimeoutError } from './errors'

export type TimeoutOptions = { signal?: AbortSignal }

export async function timeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  ms: number,
  options: TimeoutOptions = {},
): Promise<T> {
  const controller = new AbortController()
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal
  signal.throwIfAborted()
  const done = new AbortController()
  const aborted = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), {
      once: true,
      signal: done.signal,
    })
  })
  const timer = setTimeout(() => controller.abort(new TimeoutError(ms)), ms)
  try {
    return await Promise.race([fn(signal), aborted])
  } finally {
    clearTimeout(timer)
    done.abort()
  }
}

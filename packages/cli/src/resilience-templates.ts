export const RESILIENCE_ERRORS_PATH = 'src/shared/resilience/errors.ts'
export const RESILIENCE_RETRY_PATH = 'src/shared/resilience/retry.ts'
export const RESILIENCE_TIMEOUT_PATH = 'src/shared/resilience/timeout.ts'
export const RESILIENCE_BREAKER_PATH = 'src/shared/resilience/circuit-breaker.ts'
export const RESILIENCE_INDEX_PATH = 'src/shared/resilience/index.ts'
export const RESILIENCE_TEST_PATH = 'src/shared/resilience/resilience.test.ts'

export const resilienceErrorsFile = () => `export class TimeoutError extends Error {
  readonly timeoutMs: number

  constructor(timeoutMs: number) {
    super(\`Timed out after \${timeoutMs}ms\`)
    this.name = 'TimeoutError'
    this.timeoutMs = timeoutMs
  }
}

export class CircuitOpenError extends Error {
  readonly retryAfterMs: number

  constructor(retryAfterMs: number) {
    super(\`Circuit open, retry in \${retryAfterMs}ms\`)
    this.name = 'CircuitOpenError'
    this.retryAfterMs = retryAfterMs
  }
}
`

export const resilienceRetryFile = () => `import { CircuitOpenError } from './errors'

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
  if (/^\\d+$/.test(retryAfter)) return Number(retryAfter) * 1000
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
`

export const resilienceTimeoutFile = () => `import { TimeoutError } from './errors'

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
`

export const resilienceCircuitBreakerFile = () => `import { CircuitOpenError } from './errors'

export type CircuitState = 'closed' | 'open' | 'half-open'

export type CircuitBreakerOptions = {
  failureThreshold?: number
  coolDownMs?: number
  isFailure?: (error: unknown) => boolean
  isNeutral?: (error: unknown) => boolean
  now?: () => number
}

export type CircuitBreaker = {
  execute<T>(fn: () => Promise<T>): Promise<T>
  state(): CircuitState
  reset(): void
}

export function circuitBreaker(options: CircuitBreakerOptions = {}): CircuitBreaker {
  const {
    failureThreshold = 5,
    coolDownMs = 30_000,
    isFailure = () => true,
    isNeutral = () => false,
    now = Date.now,
  } = options
  let failures = 0
  let openedAt: number | undefined
  let probeStartedAt: number | undefined
  let epoch = 0

  const state = (): CircuitState => {
    if (openedAt === undefined) return 'closed'
    return now() - openedAt >= coolDownMs ? 'half-open' : 'open'
  }

  const close = () => {
    epoch += 1
    failures = 0
    probeStartedAt = undefined
    openedAt = undefined
  }

  const trip = () => {
    epoch += 1
    failures = 0
    probeStartedAt = undefined
    openedAt = now()
  }

  const succeed = () => {
    if (openedAt === undefined) failures = 0
    else close()
  }

  return {
    state,
    reset: close,
    async execute(fn) {
      const current = state()
      const probeAge = probeStartedAt === undefined ? undefined : now() - probeStartedAt
      const probeBusy = probeAge !== undefined && probeAge < coolDownMs
      if (current === 'open' || (current === 'half-open' && probeBusy)) {
        const elapsed =
          current === 'open' && openedAt !== undefined ? now() - openedAt : (probeAge ?? 0)
        throw new CircuitOpenError(Math.max(0, coolDownMs - elapsed))
      }
      const probe = current === 'half-open'
      if (probe) {
        epoch += 1
        probeStartedAt = now()
      }
      const startedIn = epoch
      try {
        const result = await fn()
        if (epoch === startedIn) succeed()
        return result
      } catch (error) {
        if (epoch !== startedIn) throw error
        if (!isFailure(error) && isNeutral(error)) {
          if (probe) probeStartedAt = undefined
        } else if (!isFailure(error)) {
          succeed()
        } else if (probe) {
          trip()
        } else {
          failures += 1
          if (failures >= failureThreshold) trip()
        }
        throw error
      }
    },
  }
}
`

export const resilienceIndexFile = () => `export * from './circuit-breaker'
export * from './errors'
export * from './retry'
export * from './timeout'
`

export const resilienceTestFile =
  () => `import { afterEach, describe, expect, it, vi } from 'vitest'
import { CircuitOpenError, circuitBreaker, retry, TimeoutError, timeout } from './index'

const fakeClock = () => {
  let time = 0
  const sleeps: number[] = []
  return {
    sleeps,
    now: () => time,
    advance: (ms: number) => {
      time += ms
    },
    sleep: async (ms: number) => {
      sleeps.push(ms)
      time += ms
    },
  }
}

const failing = (failures: number, error: unknown = new Error('boom')) => {
  let calls = 0
  return async () => {
    calls += 1
    if (calls <= failures) throw error
    return calls
  }
}

describe('retry', () => {
  it('returns the first success without sleeping', async () => {
    const clock = fakeClock()

    expect(await retry(async () => 'ok', clock)).toBe('ok')
    expect(clock.sleeps).toEqual([])
  })

  it('backs off exponentially with jitter, capped at maxDelayMs', async () => {
    const clock = fakeClock()

    await retry(failing(3), {
      ...clock,
      maxAttempts: 4,
      baseDelayMs: 100,
      maxDelayMs: 250,
      random: () => 1,
    })

    expect(clock.sleeps).toEqual([100, 200, 250])
  })

  it('applies jitter from the random source', async () => {
    const clock = fakeClock()

    await retry(failing(1), { ...clock, baseDelayMs: 100, random: () => 0.5 })

    expect(clock.sleeps).toEqual([50])
  })

  it('throws the last error after maxAttempts', async () => {
    const clock = fakeClock()
    let calls = 0

    await expect(
      retry(
        async () => {
          calls += 1
          throw new Error(\`attempt \${calls}\`)
        },
        { ...clock, maxAttempts: 3 },
      ),
    ).rejects.toThrow('attempt 3')
    expect(calls).toBe(3)
  })

  it('does not retry when shouldRetry says no', async () => {
    const clock = fakeClock()
    let calls = 0

    await expect(
      retry(
        async () => {
          calls += 1
          throw new Error('fatal')
        },
        { ...clock, shouldRetry: () => false },
      ),
    ).rejects.toThrow('fatal')
    expect(calls).toBe(1)
  })

  it('does not retry an open circuit by default', async () => {
    const clock = fakeClock()
    let calls = 0

    await expect(
      retry(async () => {
        calls += 1
        throw new CircuitOpenError(1000)
      }, clock),
    ).rejects.toBeInstanceOf(CircuitOpenError)
    expect(calls).toBe(1)
  })

  it('waits at least retryAfterMs carried by the error', async () => {
    const clock = fakeClock()

    await retry(failing(1, Object.assign(new Error('busy'), { retryAfterMs: 5000 })), {
      ...clock,
      baseDelayMs: 100,
      random: () => 1,
    })

    expect(clock.sleeps).toEqual([5000])
  })

  it('reads Retry-After as seconds or as an HTTP date', async () => {
    const clock = fakeClock()
    const date = new Date(clock.now() + 7000).toUTCString()

    await retry(failing(1, Object.assign(new Error('busy'), { retryAfter: '3' })), clock)
    await retry(failing(1, Object.assign(new Error('busy'), { retryAfter: date })), {
      ...clock,
      now: () => Date.parse(date) - 7000,
    })

    expect(clock.sleeps).toEqual([3000, 7000])
  })

  it('throws instead of sleeping when Retry-After exceeds maxDelayMs', async () => {
    const clock = fakeClock()
    let calls = 0

    await expect(
      retry(
        async () => {
          calls += 1
          throw Object.assign(new Error('busy'), { retryAfterMs: 60_000 })
        },
        { ...clock, maxDelayMs: 5000 },
      ),
    ).rejects.toThrow('busy')
    expect(clock.sleeps).toEqual([])
    expect(calls).toBe(1)
  })

  it('gives up instead of sleeping past the total deadline', async () => {
    const clock = fakeClock()
    let calls = 0

    await expect(
      retry(
        async () => {
          calls += 1
          throw new Error('slow')
        },
        { ...clock, maxAttempts: 10, baseDelayMs: 100, random: () => 1, deadlineMs: 250 },
      ),
    ).rejects.toThrow('slow')
    expect(clock.sleeps).toEqual([100])
    expect(calls).toBe(2)
  })

  it('stops sleeping when the signal aborts', async () => {
    const controller = new AbortController()
    const reason = new Error('stop')

    await expect(
      retry(
        async () => {
          throw new Error('boom')
        },
        {
          signal: controller.signal,
          sleep: async () => {
            controller.abort(reason)
          },
        },
      ),
    ).rejects.toBe(reason)
  })
})

describe('timeout', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('resolves when the call finishes in time', async () => {
    expect(await timeout(async () => 'ok', 1000)).toBe('ok')
  })

  it('rejects with TimeoutError and aborts the underlying call', async () => {
    vi.useFakeTimers()
    let received: AbortSignal | undefined
    const pending = timeout((signal) => {
      received = signal
      return new Promise<never>(() => {})
    }, 1000)
    const assertion = expect(pending).rejects.toBeInstanceOf(TimeoutError)

    await vi.advanceTimersByTimeAsync(1000)

    await assertion
    expect(received?.aborted).toBe(true)
    expect(received?.reason).toBeInstanceOf(TimeoutError)
  })

  it('propagates the call error', async () => {
    await expect(
      timeout(async () => {
        throw new Error('boom')
      }, 1000),
    ).rejects.toThrow('boom')
  })

  it('aborts when the parent signal aborts', async () => {
    const parent = new AbortController()
    const reason = new Error('cancelled')
    const pending = timeout(() => new Promise<never>(() => {}), 1000, { signal: parent.signal })

    parent.abort(reason)

    await expect(pending).rejects.toBe(reason)
  })

  it('rejects at once when the parent signal is already aborted', async () => {
    const parent = new AbortController()
    parent.abort(new Error('cancelled'))
    let called = false

    await expect(
      timeout(
        async () => {
          called = true
        },
        1000,
        { signal: parent.signal },
      ),
    ).rejects.toThrow('cancelled')
    expect(called).toBe(false)
  })
})

describe('circuitBreaker', () => {
  const boom = async () => {
    throw new Error('boom')
  }

  const trippedBreaker = async (clock: ReturnType<typeof fakeClock>) => {
    const breaker = circuitBreaker({ failureThreshold: 2, coolDownMs: 1000, now: clock.now })
    await expect(breaker.execute(boom)).rejects.toThrow('boom')
    await expect(breaker.execute(boom)).rejects.toThrow('boom')
    return breaker
  }

  it('stays closed below the failure threshold and passes results through', async () => {
    const clock = fakeClock()
    const breaker = circuitBreaker({ failureThreshold: 2, now: clock.now })

    await expect(breaker.execute(boom)).rejects.toThrow('boom')

    expect(breaker.state()).toBe('closed')
    expect(await breaker.execute(async () => 'ok')).toBe('ok')
  })

  it('counts consecutive failures only', async () => {
    const clock = fakeClock()
    const breaker = circuitBreaker({ failureThreshold: 2, now: clock.now })

    await expect(breaker.execute(boom)).rejects.toThrow('boom')
    await breaker.execute(async () => 'ok')
    await expect(breaker.execute(boom)).rejects.toThrow('boom')

    expect(breaker.state()).toBe('closed')
  })

  it('opens at the threshold and rejects without calling', async () => {
    const clock = fakeClock()
    const breaker = await trippedBreaker(clock)
    let called = false

    const rejected = breaker.execute(async () => {
      called = true
    })

    await expect(rejected).rejects.toBeInstanceOf(CircuitOpenError)
    expect(breaker.state()).toBe('open')
    expect(called).toBe(false)
  })

  it('reports the remaining cool-down on the open error', async () => {
    const clock = fakeClock()
    const breaker = await trippedBreaker(clock)
    clock.advance(400)

    await expect(breaker.execute(boom)).rejects.toMatchObject({ retryAfterMs: 600 })
  })

  it('half-opens after the cool-down and closes on a successful probe', async () => {
    const clock = fakeClock()
    const breaker = await trippedBreaker(clock)
    clock.advance(1000)

    expect(breaker.state()).toBe('half-open')
    expect(await breaker.execute(async () => 'ok')).toBe('ok')
    expect(breaker.state()).toBe('closed')
  })

  it('reopens on a failed probe and restarts the cool-down', async () => {
    const clock = fakeClock()
    const breaker = await trippedBreaker(clock)
    clock.advance(1000)

    await expect(breaker.execute(boom)).rejects.toThrow('boom')

    expect(breaker.state()).toBe('open')
    clock.advance(999)
    expect(breaker.state()).toBe('open')
    clock.advance(1)
    expect(breaker.state()).toBe('half-open')
  })

  it('lets a single probe through while half-open', async () => {
    const clock = fakeClock()
    const breaker = await trippedBreaker(clock)
    clock.advance(1000)
    let release: () => void = () => {}
    const probe = breaker.execute(() => new Promise<void>((resolve) => (release = resolve)))

    await expect(breaker.execute(async () => 'second')).rejects.toBeInstanceOf(CircuitOpenError)

    release()
    await probe
    expect(breaker.state()).toBe('closed')
  })

  it('counts a failure that lands after a concurrent success', async () => {
    const clock = fakeClock()
    const breaker = circuitBreaker({ failureThreshold: 1, now: clock.now })
    let failSecond: (error: Error) => void = () => {}
    const first = breaker.execute(async () => 'ok')
    const second = breaker.execute(() => new Promise<void>((_, reject) => (failSecond = reject)))

    await first
    failSecond(new Error('boom'))

    await expect(second).rejects.toThrow('boom')
    expect(breaker.state()).toBe('open')
  })

  it('allows a new probe once a hung probe is older than the cool-down', async () => {
    const clock = fakeClock()
    const breaker = await trippedBreaker(clock)
    clock.advance(1000)
    void breaker.execute(() => new Promise<void>(() => {}))

    await expect(breaker.execute(async () => 'second')).rejects.toBeInstanceOf(CircuitOpenError)
    clock.advance(1000)

    expect(await breaker.execute(async () => 'recovered')).toBe('recovered')
    expect(breaker.state()).toBe('closed')
  })

  it('closes when a half-open probe fails with an error isFailure rejects', async () => {
    const clock = fakeClock()
    const breaker = circuitBreaker({
      failureThreshold: 1,
      coolDownMs: 1000,
      isFailure: (error) => !(error instanceof RangeError),
      now: clock.now,
    })
    await expect(breaker.execute(boom)).rejects.toThrow('boom')
    clock.advance(1000)

    await expect(
      breaker.execute(async () => {
        throw new RangeError('not found')
      }),
    ).rejects.toBeInstanceOf(RangeError)

    expect(breaker.state()).toBe('closed')
  })

  it('ignores errors that isFailure rejects', async () => {
    const clock = fakeClock()
    const breaker = circuitBreaker({
      failureThreshold: 1,
      isFailure: (error) => !(error instanceof RangeError),
      now: clock.now,
    })

    await expect(
      breaker.execute(async () => {
        throw new RangeError('not found')
      }),
    ).rejects.toBeInstanceOf(RangeError)

    expect(breaker.state()).toBe('closed')
  })

  it('leaves the circuit untouched on a neutral error, even from a half-open probe', async () => {
    const clock = fakeClock()
    const breaker = circuitBreaker({
      failureThreshold: 1,
      coolDownMs: 1000,
      isFailure: (error) => !(error instanceof RangeError),
      isNeutral: (error) => error instanceof RangeError,
      now: clock.now,
    })
    const neutral = async () => {
      throw new RangeError('local')
    }
    await expect(breaker.execute(boom)).rejects.toThrow('boom')
    clock.advance(1000)

    await expect(breaker.execute(neutral)).rejects.toBeInstanceOf(RangeError)
    expect(breaker.state()).toBe('half-open')
    await expect(breaker.execute(neutral)).rejects.toBeInstanceOf(RangeError)
    await expect(breaker.execute(async () => 'ok')).resolves.toBe('ok')
    expect(breaker.state()).toBe('closed')
  })

  it('reset closes the circuit', async () => {
    const clock = fakeClock()
    const breaker = await trippedBreaker(clock)

    breaker.reset()

    expect(breaker.state()).toBe('closed')
  })
})

describe('composition', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('retries a timed out call through a breaker', async () => {
    vi.useFakeTimers()
    const breaker = circuitBreaker({ failureThreshold: 5 })
    let calls = 0

    const result = retry(
      () =>
        breaker.execute(() =>
          timeout((signal) => {
            calls += 1
            if (calls === 1) {
              return new Promise<string>((_, reject) => {
                signal.addEventListener('abort', () => reject(signal.reason))
              })
            }
            return Promise.resolve('ok')
          }, 100),
        ),
      { random: () => 0 },
    )
    await vi.runAllTimersAsync()

    expect(await result).toBe('ok')
    expect(calls).toBe(2)
  })
})
`

export const resilienceHints = () => [
  'resilience: retry deadlineMs bounds the waits between attempts, not an attempt itself. Wrap the call in timeout() to bound each attempt. Retry-After above maxDelayMs is not waited out, the error is thrown',
  'resilience: circuit breaker state lives in the process (Node) or the isolate (Workers). It is not shared across replicas or isolates and resets on restart or recycle. Create one breaker per dependency at module scope',
]

export const resilienceFiles = (): Record<string, string> => ({
  [RESILIENCE_ERRORS_PATH]: resilienceErrorsFile(),
  [RESILIENCE_RETRY_PATH]: resilienceRetryFile(),
  [RESILIENCE_TIMEOUT_PATH]: resilienceTimeoutFile(),
  [RESILIENCE_BREAKER_PATH]: resilienceCircuitBreakerFile(),
  [RESILIENCE_INDEX_PATH]: resilienceIndexFile(),
  [RESILIENCE_TEST_PATH]: resilienceTestFile(),
})

import { CircuitOpenError } from './errors'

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

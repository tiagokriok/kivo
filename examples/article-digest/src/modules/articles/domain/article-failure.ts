import type { FailureReason } from './entities/article.entity'

export class ArticleFailure extends Error {
  readonly reason: FailureReason
  readonly retryable: boolean

  constructor(reason: FailureReason, options: { retryable?: boolean; cause?: unknown } = {}) {
    super(`article failed: ${reason}`, { cause: options.cause })
    this.name = 'ArticleFailure'
    this.reason = reason
    this.retryable = options.retryable ?? false
  }
}

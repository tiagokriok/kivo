export type ArticleStatus = 'queued' | 'processing' | 'done' | 'failed'

export type FailureReason =
  | 'fetch_failed'
  | 'unsupported_page'
  | 'not_enough_text'
  | 'daily_limit'
  | 'summary_failed'

export type Digest = {
  title: string
  summary: string
  keyPoints: string[]
}

export type Article = {
  id: string
  url: string
  status: ArticleStatus
  digest: Digest | null
  failure: FailureReason | null
  createdAt: string
}

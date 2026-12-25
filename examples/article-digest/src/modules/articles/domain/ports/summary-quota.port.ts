export type Admission = 'ok' | 'visitor_limit' | 'daily_limit'

export type SummaryQuota = {
  // Takes one of the visitor's submissions for today.
  admit(visitor: string): Promise<Admission>
  // Takes one model call from today's total. False when none is left.
  spendModelCall(): Promise<boolean>
}

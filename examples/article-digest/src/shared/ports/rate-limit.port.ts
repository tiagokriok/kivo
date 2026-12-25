export type RateLimitHit = {
  count: number
  resetAt: number
}

export type RateLimitStore = {
  hit(key: string, windowMs: number): Promise<RateLimitHit>
}

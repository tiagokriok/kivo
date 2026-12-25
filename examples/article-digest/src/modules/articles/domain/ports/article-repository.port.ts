import type { Article, Digest, FailureReason } from '../entities/article.entity'

// What a signed-in user can reach takes the owner, so one guest never sees another's articles.
// The rest is for the queue job, which works by article id.
export type ArticleRepository = {
  list(ownerId: string): Promise<Article[]>
  getById(ownerId: string, id: string): Promise<Article | undefined>
  create(ownerId: string, url: string): Promise<Article>
  remove(ownerId: string, id: string): Promise<boolean>

  // Undefined when the article is gone or already settled.
  startProcessing(id: string): Promise<{ url: string } | undefined>
  complete(id: string, digest: Digest): Promise<void>
  fail(id: string, reason: FailureReason): Promise<void>
}

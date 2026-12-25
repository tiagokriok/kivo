import { and, desc, eq, inArray } from 'drizzle-orm'
import type { Db } from '../../../../shared/db/client'
import type { Article } from '../../domain/entities/article.entity'
import type { ArticleRepository } from '../../domain/ports/article-repository.port'
import { articlesTable as table } from './article.schema'

const LIST_LIMIT = 20

type Row = typeof table.$inferSelect

const toArticle = (row: Row): Article => ({
  id: row.id,
  url: row.url,
  status: row.status,
  digest: row.digest,
  failure: row.failure,
  createdAt: row.createdAt.toISOString(),
})

export function createDrizzleArticleRepository(db: Db): ArticleRepository {
  const owned = (ownerId: string, id: string) => and(eq(table.id, id), eq(table.ownerId, ownerId))
  return {
    list: async (ownerId) => {
      const rows = await db
        .select()
        .from(table)
        .where(eq(table.ownerId, ownerId))
        .orderBy(desc(table.createdAt))
        .limit(LIST_LIMIT)
        .all()
      return rows.map(toArticle)
    },
    getById: async (ownerId, id) => {
      const row = await db.select().from(table).where(owned(ownerId, id)).get()
      return row && toArticle(row)
    },
    create: async (ownerId, url) => {
      const values = {
        id: crypto.randomUUID(),
        ownerId,
        url,
        status: 'queued' as const,
        createdAt: new Date(),
      }
      return toArticle(await db.insert(table).values(values).returning().get())
    },
    remove: async (ownerId, id) => {
      const removed = await db.delete(table).where(owned(ownerId, id)).returning().all()
      return removed.length > 0
    },
    startProcessing: async (id) =>
      db
        .update(table)
        .set({ status: 'processing' })
        .where(and(eq(table.id, id), inArray(table.status, ['queued', 'processing'])))
        .returning({ url: table.url })
        .get(),
    complete: async (id, digest) => {
      await db.update(table).set({ status: 'done', digest }).where(eq(table.id, id))
    },
    fail: async (id, failure) => {
      await db.update(table).set({ status: 'failed', failure }).where(eq(table.id, id))
    },
  }
}

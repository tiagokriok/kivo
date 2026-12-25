import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { user } from '../../../../shared/auth/auth.schema'
import type { ArticleStatus, Digest, FailureReason } from '../../domain/entities/article.entity'

export const articlesTable = sqliteTable(
  'articles',
  {
    id: text('id').primaryKey(),
    ownerId: text('owner_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    url: text('url').notNull(),
    status: text('status').$type<ArticleStatus>().notNull(),
    digest: text('digest', { mode: 'json' }).$type<Digest>(),
    failure: text('failure').$type<FailureReason>(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (table) => [index('articles_owner_created_idx').on(table.ownerId, table.createdAt)],
)

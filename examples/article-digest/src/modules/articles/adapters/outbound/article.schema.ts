import { sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const articlesTable = sqliteTable('articles', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
})

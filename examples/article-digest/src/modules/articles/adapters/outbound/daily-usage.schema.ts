import { integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const dailyUsageTable = sqliteTable(
  'daily_usage',
  {
    day: text('day').notNull(),
    subject: text('subject').notNull(),
    count: integer('count').notNull(),
  },
  (table) => [primaryKey({ columns: [table.day, table.subject] })],
)

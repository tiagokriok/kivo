import { generateSQLiteDrizzleJson, generateSQLiteMigration } from 'drizzle-kit/api'
import { getTableName, is } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/d1'
import { SQLiteTable } from 'drizzle-orm/sqlite-core'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { afterAll } from 'vitest'

const BINDING = 'DB'

let instance: Miniflare | undefined

const database = () => {
  instance ??= new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: 'export default { fetch: () => new Response("ok") }',
      d1Databases: { [BINDING]: 'test' },
    }),
  )
  return instance.getD1Database(BINDING)
}

afterAll(async () => {
  await instance?.dispose()
  instance = undefined
})

export async function createTestDb(schema: Record<string, unknown>) {
  const d1 = await database()
  for (const value of Object.values(schema)) {
    if (is(value, SQLiteTable)) await d1.exec(`DROP TABLE IF EXISTS "${getTableName(value)}"`)
  }
  const statements = await generateSQLiteMigration(
    await generateSQLiteDrizzleJson({}),
    await generateSQLiteDrizzleJson(schema),
  )
  for (const statement of statements) await d1.prepare(statement).run()
  return drizzle(d1)
}

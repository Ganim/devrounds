// The tables Kysely knows. Add a table here in the same change as its migration (db/migrate.ts).
export interface AppInfoTable {
  key: string
  value: string
}

export interface Database {
  app_info: AppInfoTable
}

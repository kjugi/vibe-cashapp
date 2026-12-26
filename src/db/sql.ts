export type BindValue = string | number | null | Uint8Array

export type LedgerSql = {
  all<T>(sql: string, params?: BindValue[]): T[]
  one<T>(sql: string, params?: BindValue[]): T | undefined
  run(sql: string, params?: BindValue[]): void
}

export type BindValue = string | number | null | Uint8Array
export type SqlParams = BindValue[] | Record<string, BindValue>

export type LedgerSql = {
  all<T>(sql: string, params?: SqlParams): T[]
  one<T>(sql: string, params?: SqlParams): T | undefined
  run(sql: string, params?: SqlParams): void
}

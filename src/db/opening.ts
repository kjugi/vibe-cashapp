import { addDaysISO } from '../lib/period'
import type { LedgerSql } from './sql'
import type { Category, Transaction, Wallet, WalletOpening } from './types'

const OPENING_NOTE = 'Opening balance'
const OPENING_CATEGORY = 'Opening balance'

function uuid(): string {
  return crypto.randomUUID()
}

function nowIso(): string {
  return new Date().toISOString()
}

function walletById(sql: LedgerSql, id: string): Wallet {
  const wallet = sql.one<Wallet>('SELECT * FROM wallets WHERE id = ?', [id])
  if (!wallet) throw new Error('Wallet not found.')
  return wallet
}

function assertDate(date: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Date must be YYYY-MM-DD.')
}

function assertMinorAmount(amount: number, label: string): void {
  if (!Number.isInteger(amount)) throw new Error(`${label} must be a whole minor-unit amount.`)
}

function ensureCategory(sql: LedgerSql, name: string, kind: 'income' | 'expense'): Category {
  const existing = sql.one<Category>(
    'SELECT * FROM categories WHERE name = ? COLLATE NOCASE AND kind = ?',
    [name, kind],
  )
  if (existing) {
    if (existing.hidden) sql.run('UPDATE categories SET hidden = 0 WHERE id = ?', [existing.id])
    return existing
  }
  const category: Category = {
    id: uuid(),
    name,
    kind,
    is_default: 0,
    hidden: 0,
    created_at: nowIso(),
  }
  sql.run(
    'INSERT INTO categories (id, name, kind, is_default, hidden, created_at) VALUES (?, ?, ?, 0, 0, ?)',
    [category.id, category.name, category.kind, category.created_at],
  )
  return category
}

function openingRows(sql: LedgerSql, walletId: string): Transaction[] {
  return sql.all<Transaction>(
    `SELECT * FROM transactions
     WHERE is_opening = 1 AND wallet_id = ?
     ORDER BY created_at, id`,
    [walletId],
  )
}

function signedOpeningAmount(row: Transaction): number {
  if (row.kind === 'income') return row.amount
  if (row.kind === 'expense') return -row.amount
  return 0
}

function runningBalance(sql: LedgerSql, walletId: string): number {
  return (
    sql.one<{ n: number }>(
      `SELECT COALESCE(SUM(CASE
         WHEN kind = 'income' AND wallet_id = ? THEN amount
         WHEN kind = 'expense' AND wallet_id = ? THEN -amount
         WHEN kind = 'transfer' AND from_wallet_id = ? THEN -amount
         WHEN kind = 'transfer' AND to_wallet_id = ? THEN amount
         ELSE 0 END), 0) AS n
       FROM transactions`,
      [walletId, walletId, walletId, walletId],
    )?.n ?? 0
  )
}

/** Day before the wallet's earliest non-opening activity, or the day before `today`. */
export function defaultOpeningDate(sql: LedgerSql, walletId: string, today: string): string {
  assertDate(today)
  const earliest = sql.one<{ d: string | null }>(
    `SELECT MIN(date) AS d FROM transactions
     WHERE is_opening = 0 AND (
       wallet_id = ? OR from_wallet_id = ? OR to_wallet_id = ?
     )`,
    [walletId, walletId, walletId],
  )?.d
  if (earliest) return addDaysISO(earliest, -1)
  return addDaysISO(today, -1)
}

export function getWalletOpening(sql: LedgerSql, walletId: string, today: string): WalletOpening {
  walletById(sql, walletId)
  const rows = openingRows(sql, walletId)
  const amount = rows.reduce((sum, row) => sum + signedOpeningAmount(row), 0)
  return {
    amount,
    date: rows[0]?.date ?? null,
    runningBalance: runningBalance(sql, walletId),
    suggestedDate: defaultOpeningDate(sql, walletId, today),
  }
}

/**
 * Create, replace, or remove the wallet's single opening-balance row.
 * Positive amounts are stored as opening income; negative amounts as opening expense.
 * A zero amount deletes the opening row so repeated edits never pile up duplicates.
 */
export function setOpeningBalance(
  sql: LedgerSql,
  walletId: string,
  amount: number,
  date: string,
  today: string,
): WalletOpening {
  walletById(sql, walletId)
  assertMinorAmount(amount, 'Opening balance')
  assertDate(date)
  assertDate(today)

  const existing = openingRows(sql, walletId)
  if (amount === 0) {
    for (const row of existing) {
      sql.run('DELETE FROM transactions WHERE id = ?', [row.id])
    }
    return getWalletOpening(sql, walletId, today)
  }

  const kind = amount > 0 ? 'income' : 'expense'
  const abs = Math.abs(amount)
  const category = ensureCategory(sql, OPENING_CATEGORY, kind)
  const keep = existing[0]
  if (keep) {
    sql.run(
      `UPDATE transactions SET kind = ?, date = ?, amount = ?, note = ?, category_id = ?, wallet_id = ?,
       from_wallet_id = NULL, to_wallet_id = NULL, is_opening = 1 WHERE id = ?`,
      [kind, date, abs, OPENING_NOTE, category.id, walletId, keep.id],
    )
    for (const extra of existing.slice(1)) {
      sql.run('DELETE FROM transactions WHERE id = ?', [extra.id])
    }
  } else {
    sql.run(
      `INSERT INTO transactions (
        id, kind, date, amount, note, category_id, wallet_id, from_wallet_id, to_wallet_id,
        schedule_id, is_opening, unpaired_import, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 1, 0, ?)`,
      [uuid(), kind, date, abs, OPENING_NOTE, category.id, walletId, nowIso()],
    )
  }
  return getWalletOpening(sql, walletId, today)
}

/**
 * Adjust the opening balance so the wallet's running total matches `targetBalance`.
 * Activity other than the opening row is left unchanged.
 */
export function reconcileWallet(
  sql: LedgerSql,
  walletId: string,
  targetBalance: number,
  today: string,
  date?: string,
): WalletOpening {
  walletById(sql, walletId)
  assertMinorAmount(targetBalance, 'Target balance')
  const current = getWalletOpening(sql, walletId, today)
  const activity = current.runningBalance - current.amount
  const nextOpening = targetBalance - activity
  const nextDate = date || current.date || current.suggestedDate
  return setOpeningBalance(sql, walletId, nextOpening, nextDate, today)
}

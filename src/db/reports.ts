import { periodContaining } from '../lib/period'
import type { LedgerSql } from './sql'
import type { Budget, Category, ExpenseBreakdown, Transaction, Wallet, WalletMonth } from './types'

function walletById(sql: LedgerSql, id: string): Wallet {
  const wallet = sql.one<Wallet>('SELECT * FROM wallets WHERE id = ?', [id])
  if (!wallet) throw new Error('Wallet not found.')
  return wallet
}

function listWallets(sql: LedgerSql): Wallet[] {
  return sql.all<Wallet>('SELECT * FROM wallets WHERE archived = 0 ORDER BY name COLLATE NOCASE')
}

function listCategories(sql: LedgerSql): Category[] {
  return sql.all<Category>('SELECT * FROM categories ORDER BY kind, name COLLATE NOCASE')
}

function budgetCategoryIds(sql: LedgerSql, budgetId: string): string[] {
  return sql
    .all<{ category_id: string }>('SELECT category_id FROM budget_categories WHERE budget_id = ?', [budgetId])
    .map((row) => row.category_id)
}

function loadBudget(sql: LedgerSql, row: Omit<Budget, 'category_ids'>): Budget {
  return { ...row, category_ids: budgetCategoryIds(sql, row.id) }
}

function effectSql(): string {
  return `COALESCE(SUM(CASE
    WHEN kind = 'income' AND wallet_id = ? THEN amount
    WHEN kind = 'expense' AND wallet_id = ? THEN -amount
    WHEN kind = 'transfer' AND from_wallet_id = ? THEN -amount
    WHEN kind = 'transfer' AND to_wallet_id = ? THEN amount
    ELSE 0 END), 0)`
}

export function sumEffect(
  sql: LedgerSql,
  walletId: string,
  start?: string,
  end?: string,
  excludeOpening = false,
): number {
  let query = `SELECT ${effectSql()} AS n FROM transactions`
  const params: (string | number)[] = [walletId, walletId, walletId, walletId]
  const where: string[] = []
  if (start && end) {
    where.push('date >= ? AND date <= ?')
    params.push(start, end)
  }
  if (excludeOpening) where.push('is_opening = 0')
  if (where.length > 0) query += ` WHERE ${where.join(' AND ')}`
  return sql.one<{ n: number }>(query, params)?.n ?? 0
}

export function walletMonth(
  sql: LedgerSql,
  walletId: string,
  start: string,
  end: string,
  today: string,
): WalletMonth {
  const wallet = walletById(sql, walletId)
  const running = sumEffect(sql, walletId)
  const cashFlow = sumEffect(sql, walletId, start, end, true)
  const transactions = sql.all<Transaction>(
    `SELECT * FROM transactions
     WHERE date >= ? AND date <= ?
       AND is_opening = 0
       AND (
         (kind IN ('income', 'expense') AND wallet_id = ?)
         OR (kind = 'transfer' AND (from_wallet_id = ? OR to_wallet_id = ?))
       )
     ORDER BY date DESC, created_at DESC`,
    [start, end, walletId, walletId, walletId],
  )
  const expenseSlices = sql.all<{ category_id: string; amount: number }>(
    `SELECT category_id, SUM(amount) AS amount FROM transactions
     WHERE kind = 'expense' AND wallet_id = ? AND date >= ? AND date <= ? AND is_opening = 0
     GROUP BY category_id`,
    [walletId, start, end],
  )
  const cats = new Map(listCategories(sql).map((c) => [c.id, c.name]))
  const pie = expenseSlices
    .filter((s) => s.amount > 0)
    .map((s) => ({
      key: s.category_id,
      label: cats.get(s.category_id) ?? 'Unknown',
      amount: s.amount,
    }))
  const transferOut =
    sql.one<{ n: number }>(
      `SELECT COALESCE(SUM(amount), 0) AS n FROM transactions
       WHERE kind = 'transfer' AND from_wallet_id = ? AND date >= ? AND date <= ?`,
      [walletId, start, end],
    )?.n ?? 0
  if (transferOut > 0) pie.push({ key: 'transfer', label: 'Transfer', amount: transferOut })
  pie.sort((a, b) => b.amount - a.amount)

  const budgets = sql
    .all<Omit<Budget, 'category_ids'>>(
      'SELECT * FROM budgets WHERE wallet_id = ? AND archived = 0 ORDER BY name COLLATE NOCASE',
      [walletId],
    )
    .map((row) => {
      const budget = loadBudget(sql, row)
      const period = periodContaining(today, budget.roll_day)
      const spent =
        budget.category_ids.length === 0
          ? 0
          : (sql.one<{ n: number }>(
              `SELECT COALESCE(SUM(amount), 0) AS n FROM transactions
               WHERE kind = 'expense' AND wallet_id = ? AND date >= ? AND date <= ?
                 AND is_opening = 0
                 AND category_id IN (${budget.category_ids.map(() => '?').join(',')})`,
              [walletId, period.start, period.end, ...budget.category_ids],
            )?.n ?? 0)
      return { ...budget, spent, periodStart: period.start, periodEnd: period.end }
    })

  return { wallet, runningBalance: running, cashFlow, pie, transactions, budgets }
}

export function expensesByCategory(sql: LedgerSql, start: string, end: string): ExpenseBreakdown[] {
  const cats = new Map(listCategories(sql).map((c) => [c.id, c.name]))
  const groups = new Map<string, ExpenseBreakdown>()
  for (const wallet of listWallets(sql)) {
    if (!groups.has(wallet.currency)) {
      groups.set(wallet.currency, { currency: wallet.currency, total: 0, slices: [] })
    }
  }
  const rows = sql.all<{ currency: string; category_id: string | null; amount: number }>(
    `SELECT w.currency AS currency, t.category_id AS category_id, SUM(t.amount) AS amount
     FROM transactions t
     JOIN wallets w ON w.id = t.wallet_id
     WHERE t.kind = 'expense' AND t.is_opening = 0 AND w.archived = 0 AND t.date >= ? AND t.date <= ?
     GROUP BY w.currency, t.category_id`,
    [start, end],
  )
  for (const row of rows) {
    if (row.amount <= 0) continue
    let group = groups.get(row.currency)
    if (!group) {
      group = { currency: row.currency, total: 0, slices: [] }
      groups.set(row.currency, group)
    }
    group.total += row.amount
    group.slices.push({
      key: row.category_id ?? 'unknown',
      label: cats.get(row.category_id ?? '') ?? 'Unknown',
      amount: row.amount,
    })
  }
  for (const group of groups.values()) {
    group.slices.sort((a, b) => b.amount - a.amount)
  }
  return [...groups.values()].sort((a, b) => a.currency.localeCompare(b.currency))
}

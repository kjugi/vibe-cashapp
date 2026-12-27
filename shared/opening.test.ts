import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import initSqlJs, { type Database } from 'sql.js'
import { SCHEMA_SQL, DEFAULT_CATEGORIES } from '../src/db/schema.ts'
import { getWalletOpening, reconcileWallet, setOpeningBalance } from '../src/db/opening.ts'
import { expensesByCategory, walletMonth } from '../src/db/reports.ts'
import type { LedgerSql } from '../src/db/sql.ts'
import type { Category, Transaction, Wallet } from '../src/db/types.ts'

const TODAY = '2026-12-26'
const MONTH_START = '2026-12-01'
const MONTH_END = '2026-12-31'

function wrapSql(db: Database): LedgerSql {
  return {
    all<T>(sql: string, params: (string | number | null)[] | Record<string, string | number | null> = []) {
      const stmt = db.prepare(sql)
      stmt.bind(params)
      const rows: T[] = []
      while (stmt.step()) rows.push(stmt.getAsObject() as T)
      stmt.free()
      return rows
    },
    one<T>(sql: string, params: (string | number | null)[] | Record<string, string | number | null> = []) {
      return this.all<T>(sql, params)[0]
    },
    run(sql: string, params: (string | number | null)[] | Record<string, string | number | null> = []) {
      db.run(sql, params)
    },
  }
}

async function openMemoryDb(): Promise<{ db: Database; sql: LedgerSql }> {
  const SQL = await initSqlJs()
  const db = new SQL.Database()
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec(SCHEMA_SQL)
  const created = '2026-01-01T00:00:00.000Z'
  for (const cat of DEFAULT_CATEGORIES) {
    db.run('INSERT INTO categories (id, name, kind, is_default, hidden, created_at) VALUES (?, ?, ?, 1, 0, ?)', [
      crypto.randomUUID(),
      cat.name,
      cat.kind,
      created,
    ])
  }
  return { db, sql: wrapSql(db) }
}

function category(sql: LedgerSql, name: string, kind: 'income' | 'expense'): Category {
  const row = sql.one<Category>('SELECT * FROM categories WHERE name = ? AND kind = ?', [name, kind])
  if (!row) throw new Error(`Missing category ${name}`)
  return row
}

function createWallet(sql: LedgerSql, name: string, currency = 'PLN'): Wallet {
  const wallet: Wallet = {
    id: crypto.randomUUID(),
    name,
    currency,
    archived: 0,
    created_at: '2026-01-01T00:00:00.000Z',
  }
  sql.run('INSERT INTO wallets (id, name, currency, archived, created_at) VALUES (?, ?, ?, 0, ?)', [
    wallet.id,
    wallet.name,
    wallet.currency,
    wallet.created_at,
  ])
  return wallet
}

function insertTxn(
  sql: LedgerSql,
  input: {
    kind: 'income' | 'expense'
    date: string
    amount: number
    walletId: string
    categoryId: string
    note?: string
    opening?: boolean
  },
): void {
  sql.run(
    `INSERT INTO transactions (
      id, kind, date, amount, note, category_id, wallet_id, from_wallet_id, to_wallet_id,
      schedule_id, is_opening, unpaired_import, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?, 0, ?)`,
    [
      crypto.randomUUID(),
      input.kind,
      input.date,
      input.amount,
      input.note ?? '',
      input.categoryId,
      input.walletId,
      input.opening ? 1 : 0,
      '2026-12-01T00:00:00.000Z',
    ],
  )
}

function openingRows(sql: LedgerSql, walletId: string): Transaction[] {
  return sql.all<Transaction>('SELECT * FROM transactions WHERE wallet_id = ? AND is_opening = 1', [walletId])
}

describe('wallet opening balance and reconcile', () => {
  it('reconciles a negative running balance up to a positive target', async () => {
    const { sql } = await openMemoryDb()
    const wallet = createWallet(sql, 'Everyday')
    const food = category(sql, 'Food', 'expense')
    insertTxn(sql, {
      kind: 'expense',
      date: '2026-11-04',
      amount: 18500,
      walletId: wallet.id,
      categoryId: food.id,
      note: 'Groceries',
    })

    const before = getWalletOpening(sql, wallet.id, TODAY)
    assert.equal(before.runningBalance, -18500)
    assert.equal(before.amount, 0)
    assert.equal(before.suggestedDate, '2026-11-03')

    const after = reconcileWallet(sql, wallet.id, 42000, TODAY)
    assert.equal(after.runningBalance, 42000)
    assert.equal(after.amount, 60500)
    assert.equal(after.date, '2026-11-03')

    const rows = openingRows(sql, wallet.id)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]?.kind, 'income')
    assert.equal(rows[0]?.amount, 60500)
    assert.equal(rows[0]?.is_opening, 1)
  })

  it('reconciles downward with a negative opening expense', async () => {
    const { sql } = await openMemoryDb()
    const wallet = createWallet(sql, 'Savings')
    const salary = category(sql, 'Salary', 'income')
    insertTxn(sql, {
      kind: 'income',
      date: '2026-10-15',
      amount: 80000,
      walletId: wallet.id,
      categoryId: salary.id,
      note: 'Pay',
    })

    const after = reconcileWallet(sql, wallet.id, 12500, TODAY)
    assert.equal(after.runningBalance, 12500)
    assert.equal(after.amount, -67500)

    const rows = openingRows(sql, wallet.id)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]?.kind, 'expense')
    assert.equal(rows[0]?.amount, 67500)
    assert.equal(rows[0]?.date, '2026-10-14')
  })

  it('updates the existing opening row when reconciling again', async () => {
    const { sql } = await openMemoryDb()
    const wallet = createWallet(sql, 'Everyday')
    const food = category(sql, 'Food', 'expense')
    insertTxn(sql, {
      kind: 'expense',
      date: '2026-09-02',
      amount: 30000,
      walletId: wallet.id,
      categoryId: food.id,
    })

    const first = reconcileWallet(sql, wallet.id, 50000, TODAY)
    const firstId = openingRows(sql, wallet.id)[0]?.id
    assert.equal(first.amount, 80000)
    assert.ok(firstId)

    const second = reconcileWallet(sql, wallet.id, 10000, TODAY)
    const rows = openingRows(sql, wallet.id)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]?.id, firstId)
    assert.equal(second.runningBalance, 10000)
    assert.equal(second.amount, 40000)

    const zeroed = reconcileWallet(sql, wallet.id, -30000, TODAY)
    assert.equal(zeroed.runningBalance, -30000)
    assert.equal(zeroed.amount, 0)
    assert.equal(openingRows(sql, wallet.id).length, 0)
  })

  it('does not distort this month cash flow when reconciling historical balances', async () => {
    const { sql } = await openMemoryDb()
    const wallet = createWallet(sql, 'Everyday')
    const food = category(sql, 'Food', 'expense')
    const salary = category(sql, 'Salary', 'income')
    insertTxn(sql, {
      kind: 'income',
      date: '2026-12-05',
      amount: 20000,
      walletId: wallet.id,
      categoryId: salary.id,
    })
    insertTxn(sql, {
      kind: 'expense',
      date: '2026-12-10',
      amount: 7500,
      walletId: wallet.id,
      categoryId: food.id,
    })

    const before = walletMonth(sql, wallet.id, MONTH_START, MONTH_END, TODAY)
    assert.equal(before.cashFlow, 12500)
    assert.equal(before.runningBalance, 12500)

    reconcileWallet(sql, wallet.id, 90000, TODAY, '2026-12-02')
    const after = walletMonth(sql, wallet.id, MONTH_START, MONTH_END, TODAY)
    assert.equal(after.runningBalance, 90000)
    assert.equal(after.cashFlow, 12500)
    assert.equal(after.transactions.length, 2)
    assert.equal(
      after.transactions.every((txn) => txn.is_opening === 0),
      true,
    )
  })

  it('keeps opening adjustments out of spending pies and expensesByCategory', async () => {
    const { sql } = await openMemoryDb()
    const wallet = createWallet(sql, 'Everyday')
    const food = category(sql, 'Food', 'expense')
    insertTxn(sql, {
      kind: 'expense',
      date: '2026-12-08',
      amount: 6400,
      walletId: wallet.id,
      categoryId: food.id,
      note: 'Market',
    })

    setOpeningBalance(sql, wallet.id, -22000, '2026-12-03', TODAY)

    const month = walletMonth(sql, wallet.id, MONTH_START, MONTH_END, TODAY)
    assert.equal(month.runningBalance, -28400)
    assert.equal(month.pie.length, 1)
    assert.equal(month.pie[0]?.label, 'Food')
    assert.equal(month.pie[0]?.amount, 6400)
    assert.equal(
      month.pie.some((slice) => slice.label === 'Opening balance'),
      false,
    )

    const spent = expensesByCategory(sql, MONTH_START, MONTH_END)
    assert.equal(spent.length, 1)
    assert.equal(spent[0]?.currency, 'PLN')
    assert.equal(spent[0]?.total, 6400)
    assert.deepEqual(
      spent[0]?.slices.map((slice) => slice.label),
      ['Food'],
    )
  })

  it('replaces a positive opening with a negative one on the same row', async () => {
    const { sql } = await openMemoryDb()
    const wallet = createWallet(sql, 'Savings')
    setOpeningBalance(sql, wallet.id, 15000, '2026-01-01', TODAY)
    const firstId = openingRows(sql, wallet.id)[0]?.id
    setOpeningBalance(sql, wallet.id, -2500, '2026-01-02', TODAY)
    const rows = openingRows(sql, wallet.id)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]?.id, firstId)
    assert.equal(rows[0]?.kind, 'expense')
    assert.equal(rows[0]?.amount, 2500)
    assert.equal(getWalletOpening(sql, wallet.id, TODAY).runningBalance, -2500)
  })
})

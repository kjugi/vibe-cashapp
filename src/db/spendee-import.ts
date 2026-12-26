import { planSpendeeImport, type PlannedSpendeeTxn, type SpendeeRow } from '../lib/spendee'
import type { Category, NewTransaction, Transaction, Wallet } from './types'

type BindValue = string | number | null | Uint8Array

export type SpendeeSql = {
  all<T>(sql: string, params?: BindValue[]): T[]
  one<T>(sql: string, params?: BindValue[]): T | undefined
  run(sql: string, params?: BindValue[]): void
  exec(sql: string): void
}

export type SpendeeImportResult = {
  created: number
  pairedTransfers: number
  unpaired: number
  skippedDuplicates: number
  walletsCreated: { name: string; currency: string; sameNameOtherCurrency: boolean }[]
}

export type SpendeeImportHelpers = {
  ensureWallet(name: string, currency: string): Wallet
  ensureCategory(name: string, kind: 'income' | 'expense'): Category
  insertTxn(input: NewTransaction, extra?: { unpaired?: boolean }): string
}

type ExistingTxn = Transaction & {
  wallet_name: string | null
  wallet_currency: string | null
  from_name: string | null
  from_currency: string | null
  to_name: string | null
  to_currency: string | null
  used?: boolean
}

function uuid(): string {
  return crypto.randomUUID()
}

function nowIso(): string {
  return new Date().toISOString()
}

function sameName(a: string | null | undefined, b: string): boolean {
  return (a ?? '').trim().toLowerCase() === b.trim().toLowerCase()
}

function ensureWallet(
  db: SpendeeSql,
  name: string,
  currency: string,
  createdNotes: SpendeeImportResult['walletsCreated'],
): Wallet {
  const existing = db.one<Wallet>(
    'SELECT * FROM wallets WHERE name = ? COLLATE NOCASE AND currency = ? AND archived = 0',
    [name, currency],
  )
  if (existing) return existing
  const same = db.one<Wallet>('SELECT * FROM wallets WHERE name = ? COLLATE NOCASE AND archived = 0', [name])
  const w: Wallet = { id: uuid(), name, currency, archived: 0, created_at: nowIso() }
  db.run('INSERT INTO wallets (id, name, currency, archived, created_at) VALUES (?, ?, ?, 0, ?)', [
    w.id,
    w.name,
    w.currency,
    w.created_at,
  ])
  createdNotes.push({
    name,
    currency,
    sameNameOtherCurrency: Boolean(same && same.currency !== currency),
  })
  return w
}

function ensureCategory(db: SpendeeSql, name: string, kind: 'income' | 'expense'): Category {
  const existing = db.one<Category>(
    'SELECT * FROM categories WHERE name = ? COLLATE NOCASE AND kind = ?',
    [name, kind],
  )
  if (existing) {
    if (existing.hidden) db.run('UPDATE categories SET hidden = 0 WHERE id = ?', [existing.id])
    return existing
  }
  const c: Category = {
    id: uuid(),
    name,
    kind,
    is_default: 0,
    hidden: 0,
    created_at: nowIso(),
  }
  db.run('INSERT INTO categories (id, name, kind, is_default, hidden, created_at) VALUES (?, ?, ?, 0, 0, ?)', [
    c.id,
    c.name,
    c.kind,
    c.created_at,
  ])
  return c
}

function insertTxn(
  db: SpendeeSql,
  input: {
    kind: 'income' | 'expense' | 'transfer'
    date: string
    amount: number
    note: string
    category_id?: string | null
    wallet_id?: string | null
    from_wallet_id?: string | null
    to_wallet_id?: string | null
    unpaired?: boolean
  },
): void {
  db.run(
    `INSERT INTO transactions (
      id, kind, date, amount, note, category_id, wallet_id, from_wallet_id, to_wallet_id,
      schedule_id, is_opening, unpaired_import, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      uuid(),
      input.kind,
      input.date,
      input.amount,
      input.note ?? '',
      input.kind === 'transfer' ? null : (input.category_id ?? null),
      input.kind === 'transfer' ? null : (input.wallet_id ?? null),
      input.kind === 'transfer' ? (input.from_wallet_id ?? null) : null,
      input.kind === 'transfer' ? (input.to_wallet_id ?? null) : null,
      null,
      0,
      input.unpaired ? 1 : 0,
      nowIso(),
    ],
  )
}

/**
 * Load ledger rows that could match this import.
 * Skips the query when the ledger is empty. Otherwise reads only transactions
 * whose `date` falls between the earliest and latest dates in the planned import.
 */
function loadExisting(db: SpendeeSql, planned: PlannedSpendeeTxn[]): ExistingTxn[] {
  if (planned.length === 0) return []
  const count = db.one<{ n: number }>('SELECT COUNT(*) AS n FROM transactions')?.n ?? 0
  if (count === 0) return []

  let minDate = planned[0].date
  let maxDate = planned[0].date
  for (const item of planned) {
    if (item.date < minDate) minDate = item.date
    if (item.date > maxDate) maxDate = item.date
  }

  return db.all<ExistingTxn>(
    `SELECT t.*,
            w.name AS wallet_name, w.currency AS wallet_currency,
            fw.name AS from_name, fw.currency AS from_currency,
            tw.name AS to_name, tw.currency AS to_currency
     FROM transactions t
     LEFT JOIN wallets w ON w.id = t.wallet_id
     LEFT JOIN wallets fw ON fw.id = t.from_wallet_id
     LEFT JOIN wallets tw ON tw.id = t.to_wallet_id
     WHERE t.date >= ? AND t.date <= ?`,
    [minDate, maxDate],
  )
}

function takeMatch(existing: ExistingTxn[], pred: (txn: ExistingTxn) => boolean): ExistingTxn | undefined {
  const found = existing.find((txn) => !txn.used && pred(txn))
  if (found) found.used = true
  return found
}

/**
 * Occurrence-aware duplicate check used only during Spendee import.
 * It is ready for importing the same Spendee export more than once.
 *
 * Compares a planned row with transactions already in the ledger, including
 * handwritten rows. Matching uses the Spendee transaction `date`, not `created_at`.
 * A matched existing row is marked used, so two identical coffees already stored
 * consume two incoming copies and a third identical coffee in the same file still
 * inserts. Rows inserted by the current import are not added back to `existing`,
 * so two identical coffees in one fresh export both import.
 *
 * Income/expense key: kind, date, wallet name, currency, amount, note, unpaired flag.
 * Transfer key: date, from/to wallet name and currency, amount, note.
 * A paired transfer also matches an earlier unpaired outgoing/incoming pair, and
 * an unpaired leg matches an existing transfer on that wallet, date, and amount.
 */
function isDuplicate(existing: ExistingTxn[], item: PlannedSpendeeTxn): { duplicate: boolean; rows: number } {
  if (item.kind === 'transfer') {
    const transfer = takeMatch(
      existing,
      (txn) =>
        txn.kind === 'transfer' &&
        txn.date === item.date &&
        txn.amount === item.amount &&
        txn.note === item.note &&
        sameName(txn.from_name, item.fromWallet) &&
        txn.from_currency === item.fromCurrency &&
        sameName(txn.to_name, item.toWallet) &&
        txn.to_currency === item.toCurrency,
    )
    if (transfer) return { duplicate: true, rows: 2 }

    const out = existing.find(
      (txn) =>
        !txn.used &&
        txn.kind === 'expense' &&
        txn.unpaired_import === 1 &&
        txn.date === item.date &&
        txn.amount === item.amount &&
        sameName(txn.wallet_name, item.fromWallet) &&
        txn.wallet_currency === item.fromCurrency,
    )
    const inn = existing.find(
      (txn) =>
        !txn.used &&
        txn.kind === 'income' &&
        txn.unpaired_import === 1 &&
        txn.date === item.date &&
        txn.amount === item.amount &&
        sameName(txn.wallet_name, item.toWallet) &&
        txn.wallet_currency === item.toCurrency,
    )
    if (out && inn) {
      out.used = true
      inn.used = true
      return { duplicate: true, rows: 2 }
    }
    return { duplicate: false, rows: 0 }
  }

  const same = takeMatch(
    existing,
    (txn) =>
      txn.kind === item.kind &&
      txn.date === item.date &&
      txn.amount === item.amount &&
      txn.note === item.note &&
      sameName(txn.wallet_name, item.wallet) &&
      txn.wallet_currency === item.currency &&
      (txn.unpaired_import === 1) === item.unpaired,
  )
  if (same) return { duplicate: true, rows: 1 }

  if (item.unpaired) {
    const transfer = takeMatch(existing, (txn) => {
      if (txn.kind !== 'transfer' || txn.date !== item.date || txn.amount !== item.amount) return false
      if (item.kind === 'expense') {
        return sameName(txn.from_name, item.wallet) && txn.from_currency === item.currency
      }
      return sameName(txn.to_name, item.wallet) && txn.to_currency === item.currency
    })
    if (transfer) return { duplicate: true, rows: 1 }
  }

  return { duplicate: false, rows: 0 }
}

function hadSameNameOtherCurrency(db: SpendeeSql, name: string, currency: string): boolean {
  const same = db.one<Wallet>('SELECT * FROM wallets WHERE name = ? COLLATE NOCASE AND archived = 0', [name])
  return Boolean(same && same.currency !== currency)
}

/**
 * Insert planned Spendee rows in one transaction.
 * Before each insert, skip a row when `isDuplicate` finds an unused matching
 * ledger row from an earlier import or an overlapping export. This covers
 * importing the same Spendee export multiple times.
 */
export function importSpendeeRows(
  db: SpendeeSql,
  rows: SpendeeRow[],
  helpers?: SpendeeImportHelpers,
): SpendeeImportResult {
  const plan = planSpendeeImport(rows)
  const existing = loadExisting(db, plan.planned)
  const walletsCreated: SpendeeImportResult['walletsCreated'] = []
  let created = 0
  let skippedDuplicates = 0

  const walletFor = (name: string, currency: string): Wallet => {
    if (!helpers) return ensureWallet(db, name, currency, walletsCreated)
    const before = db.one<Wallet>(
      'SELECT * FROM wallets WHERE name = ? COLLATE NOCASE AND currency = ? AND archived = 0',
      [name, currency],
    )
    const collision = !before && hadSameNameOtherCurrency(db, name, currency)
    const wallet = helpers.ensureWallet(name, currency)
    if (!before) walletsCreated.push({ name, currency, sameNameOtherCurrency: collision })
    return wallet
  }
  const categoryFor = (name: string, kind: 'income' | 'expense'): Category =>
    helpers ? helpers.ensureCategory(name, kind) : ensureCategory(db, name, kind)
  const writeTxn = (
    input: NewTransaction,
    extra?: { unpaired?: boolean },
  ): void => {
    if (helpers) {
      helpers.insertTxn(input, extra)
      return
    }
    insertTxn(db, { ...input, unpaired: extra?.unpaired })
  }

  db.exec('BEGIN')
  try {
    for (const item of plan.planned) {
      const dup = isDuplicate(existing, item)
      if (dup.duplicate) {
        skippedDuplicates += dup.rows
        continue
      }
      if (item.kind === 'transfer') {
        const from = walletFor(item.fromWallet, item.fromCurrency)
        const to = walletFor(item.toWallet, item.toCurrency)
        writeTxn({
          kind: 'transfer',
          date: item.date,
          amount: item.amount,
          note: item.note,
          from_wallet_id: from.id,
          to_wallet_id: to.id,
        })
        created += 1
        continue
      }
      const wallet = walletFor(item.wallet, item.currency)
      const cat = categoryFor(item.category, item.kind)
      writeTxn(
        {
          kind: item.kind,
          date: item.date,
          amount: item.amount,
          note: item.note,
          wallet_id: wallet.id,
          category_id: cat.id,
        },
        { unpaired: item.unpaired },
      )
      created += 1
    }
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }

  return {
    created,
    pairedTransfers: plan.pairedTransfers,
    unpaired: plan.unpairedTransfers,
    skippedDuplicates,
    walletsCreated,
  }
}

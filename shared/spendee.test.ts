import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import initSqlJs, { type Database } from 'sql.js'
import { detectCsvDelimiter, parseCsv } from '../src/lib/csv.ts'
import { toISODate } from '../src/lib/period.ts'
import {
  parseSpendeeAmount,
  parseSpendeeCsv,
  parseSpendeeFiles,
  planSpendeeImport,
  toSpendeeLocalDate,
} from '../src/lib/spendee.ts'
import { SCHEMA_SQL } from '../src/db/schema.ts'
import { importSpendeeRows, type SpendeeSql } from '../src/db/spendee-import.ts'
import type { Transaction, Wallet } from '../src/db/types.ts'

const HEADER = 'Date,Wallet,Type,Category name,Amount,Currency,Note,Labels,Author'
const QUOTED_HEADER = 'Date,Wallet,Type,"Category name",Amount,Currency,Note,Labels,Author'

function csv(rows: string[], header = HEADER): string {
  return [header, ...rows].join('\n')
}

function wrapSql(db: Database): SpendeeSql {
  return {
    all<T>(sql: string, params: (string | number | null)[] = []) {
      const stmt = db.prepare(sql)
      stmt.bind(params)
      const rows: T[] = []
      while (stmt.step()) rows.push(stmt.getAsObject() as T)
      stmt.free()
      return rows
    },
    one<T>(sql: string, params: (string | number | null)[] = []) {
      return this.all<T>(sql, params)[0]
    },
    run(sql: string, params: (string | number | null)[] = []) {
      db.run(sql, params)
    },
    exec(sql: string) {
      db.exec(sql)
    },
  }
}

async function openMemoryDb(): Promise<{ db: Database; sql: SpendeeSql }> {
  const SQL = await initSqlJs()
  const db = new SQL.Database()
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec(SCHEMA_SQL)
  return { db, sql: wrapSql(db) }
}

function listTxns(sql: SpendeeSql): Transaction[] {
  return sql.all<Transaction>('SELECT * FROM transactions ORDER BY date, created_at, id')
}

function listWallets(sql: SpendeeSql): Wallet[] {
  return sql.all<Wallet>('SELECT * FROM wallets ORDER BY name, currency')
}

describe('CSV delimiter and BOM', () => {
  it('strips a UTF-8 BOM and still reads quoted headers', () => {
    const text = `\uFEFF${csv(['2019-01-08,Everyday,Expense,Food,-12.50,PLN,Lunch,,'])}`
    const parsed = parseSpendeeCsv(text, 'everyday.csv')
    assert.equal(parsed.rows.length, 1)
    assert.equal(parsed.rows[0]?.category, 'Food')
    assert.equal(parsed.rows[0]?.amount, 1250)
  })

  it('detects comma, semicolon, and tab delimiters', () => {
    assert.equal(detectCsvDelimiter(HEADER), ',')
    assert.equal(detectCsvDelimiter(HEADER.replaceAll(',', ';')), ';')
    assert.equal(detectCsvDelimiter(HEADER.replaceAll(',', '\t')), '\t')
    const semi = parseCsv('Date;Wallet\n2019-01-08;Everyday', ';')
    assert.deepEqual(semi[1], ['2019-01-08', 'Everyday'])
  })

  it('parses a semicolon Spendee file with comma decimals', () => {
    const text = [
      HEADER.replaceAll(',', ';'),
      '2019-01-08;Everyday;Expense;Food;-12,50;PLN;Lunch;;',
    ].join('\n')
    const parsed = parseSpendeeCsv(text, 'semi.csv')
    assert.equal(parsed.issues.length, 0)
    assert.equal(parsed.rows[0]?.amount, 1250)
  })
})

describe('amount parsing', () => {
  it('rounds high-precision Spendee amounts to minor units', () => {
    assert.equal(parseSpendeeAmount('-1802.40000000'), -180240)
    assert.equal(parseSpendeeAmount('  12.5  '), 1250)
  })

  it('accepts thousands separators and whitespace', () => {
    assert.equal(parseSpendeeAmount('1,234.56'), 123456)
    assert.equal(parseSpendeeAmount('1 234.56'), 123456)
    assert.equal(parseSpendeeAmount('1.234,56', ';'), 123456)
  })
})

describe('dates', () => {
  it('keeps date-only values on that calendar day', () => {
    assert.deepEqual(toSpendeeLocalDate('2019-01-08'), {
      date: '2019-01-08',
      timestampMs: new Date(2019, 0, 8).getTime(),
    })
  })

  it('maps ISO UTC timestamps to the local calendar date of that instant', () => {
    const raw = '2019-01-08T23:00:00+00:00'
    const mapped = toSpendeeLocalDate(raw)
    assert.equal(mapped.date, toISODate(new Date(raw)))
    assert.equal(mapped.timestampMs, Date.parse(raw))
  })
})

describe('row validation', () => {
  it('skips 0.00 rows and reports the count', () => {
    const parsed = parseSpendeeCsv(
      csv([
        '2019-01-08,Everyday,Expense,Food,0.00,PLN,Zero,,',
        '2019-01-08,Everyday,Expense,Food,-4.00,PLN,Coffee,,',
      ]),
    )
    assert.equal(parsed.skippedZero, 1)
    assert.equal(parsed.rows.length, 1)
    assert.equal(parsed.rows[0]?.note, 'Coffee')
  })

  it('keeps rows with missing categories', () => {
    const parsed = parseSpendeeCsv(csv(['2019-01-08,Everyday,Expense,,-4.00,PLN,Snack,,']))
    assert.equal(parsed.rows.length, 1)
    assert.equal(parsed.rows[0]?.category, '')
  })

  it('reports malformed rows without dropping the rest of the file', () => {
    const parsed = parseSpendeeCsv(
      csv([
        'not-a-date,Everyday,Expense,Food,-4.00,PLN,Bad date,,',
        '2019-01-08,,Expense,Food,-4.00,PLN,No wallet,,',
        '2019-01-08,Everyday,Expense,Food,abc,PLN,Bad amount,,',
        '2019-01-08,Everyday,Expense,Food,-4.00,PLN,Good,,',
      ]),
      'broken.csv',
    )
    assert.equal(parsed.rows.length, 1)
    assert.equal(parsed.skippedInvalid, 3)
    assert.equal(parsed.issues.length, 3)
    assert.equal(parsed.issues[0]?.file, 'broken.csv')
  })
})

describe('multi-file merge and transfer pairing', () => {
  const walletA = csv(
    [
      '2019-03-01T10:00:00+00:00,Everyday,Expense,Food,-8.00,PLN,Lunch,,',
      '2019-03-02T12:00:00+00:00,Everyday,Outgoing Transfer,,-50.00,PLN,Move,,',
      '2019-03-03T09:00:00+00:00,Everyday,Outgoing Transfer,,-20.00,PLN,To euro,,',
      '2019-03-04T09:00:00+00:00,Everyday,Outgoing Transfer,,-15.00,PLN,One sided,,',
    ],
    QUOTED_HEADER,
  )
  const walletB = csv([
    '2019-03-02T12:00:05+00:00,Savings,Incoming Transfer,,50.00,PLN,Move,,',
    '2019-03-05T09:00:00+00:00,Savings,Income,Salary,1000.00,PLN,Pay,,',
  ])
  const walletC = csv(['2019-03-03T09:00:00+00:00,Travel,Incoming Transfer,,18.00,EUR,From pln,,'])

  it('merges files and pairs same-currency transfers across wallets', () => {
    const parsed = parseSpendeeFiles([
      { name: 'everyday.csv', text: walletA },
      { name: 'savings.csv', text: walletB },
      { name: 'travel.csv', text: walletC },
    ])
    assert.equal(parsed.rows.length, 7)
    const plan = planSpendeeImport(parsed.rows)
    assert.equal(plan.pairedTransfers, 1)
    assert.equal(plan.unpairedTransfers, 3)
    const transfer = plan.planned.find((p) => p.kind === 'transfer')
    assert.ok(transfer && transfer.kind === 'transfer')
    assert.equal(transfer.fromWallet, 'Everyday')
    assert.equal(transfer.toWallet, 'Savings')
    const unpaired = plan.planned.filter((p) => p.kind !== 'transfer' && p.unpaired)
    assert.equal(unpaired.length, 3)
  })

  it('pairs the closest timestamps and does not double-pair', () => {
    const parsed = parseSpendeeFiles([
      {
        name: 'a.csv',
        text: csv([
          '2019-04-01T10:00:00+00:00,Everyday,Outgoing Transfer,,-10.00,PLN,First,,',
          '2019-04-01T12:00:00+00:00,Everyday,Outgoing Transfer,,-10.00,PLN,Second,,',
        ]),
      },
      {
        name: 'b.csv',
        text: csv([
          '2019-04-01T12:00:02+00:00,Savings,Incoming Transfer,,10.00,PLN,Second,,',
          '2019-04-01T10:00:02+00:00,Savings,Incoming Transfer,,10.00,PLN,First,,',
        ]),
      },
    ])
    const plan = planSpendeeImport(parsed.rows)
    assert.equal(plan.pairedTransfers, 2)
    const notes = plan.planned.filter((p) => p.kind === 'transfer').map((p) => p.note).sort()
    assert.deepEqual(notes, ['First', 'Second'])
  })
})

describe('database import', () => {
  it('creates separate wallets when the same name is used in two currencies', async () => {
    const { sql } = await openMemoryDb()
    const parsed = parseSpendeeFiles([
      { name: 'pln.csv', text: csv(['2019-05-01,Cash,Expense,Food,-5.00,PLN,Snack,,']) },
      { name: 'eur.csv', text: csv(['2019-05-01,Cash,Expense,Food,-6.00,EUR,Snack,,']) },
    ])
    const result = importSpendeeRows(sql, parsed.rows)
    assert.equal(result.created, 2)
    const wallets = listWallets(sql)
    assert.equal(wallets.length, 2)
    assert.deepEqual(
      wallets.map((w) => `${w.name}:${w.currency}`).sort(),
      ['Cash:EUR', 'Cash:PLN'],
    )
    assert.equal(result.walletsCreated.some((w) => w.sameNameOtherCurrency), true)
  })

  it('fills missing categories with Other / Other income', async () => {
    const { sql } = await openMemoryDb()
    const parsed = parseSpendeeCsv(
      csv([
        '2019-05-02,Everyday,Expense,,-3.00,PLN,No cat,,',
        '2019-05-02,Everyday,Income,,9.00,PLN,No cat in,,',
      ]),
    )
    importSpendeeRows(sql, parsed.rows)
    const cats = sql.all<{ name: string; kind: string }>(
      `SELECT c.name AS name, t.kind AS kind
       FROM transactions t JOIN categories c ON c.id = t.category_id
       ORDER BY t.kind`,
    )
    assert.deepEqual(cats, [
      { name: 'Other', kind: 'expense' },
      { name: 'Other income', kind: 'income' },
    ])
  })

  it('does not abort the import when a 0.00 row is present', async () => {
    const { sql } = await openMemoryDb()
    const parsed = parseSpendeeCsv(
      csv([
        '2019-05-03,Everyday,Expense,Food,0.00,PLN,Zero,,',
        '2019-05-03,Everyday,Expense,Food,-7.00,PLN,Soup,,',
      ]),
    )
    const result = importSpendeeRows(sql, parsed.rows)
    assert.equal(parsed.skippedZero, 1)
    assert.equal(result.created, 1)
    assert.equal(listTxns(sql).length, 1)
  })

  it('pairs transfers across files and stores unpaired legs without throwing', async () => {
    const { sql } = await openMemoryDb()
    const parsed = parseSpendeeFiles([
      {
        name: 'everyday.csv',
        text: csv([
          '2019-06-01T08:00:00+00:00,Everyday,Outgoing Transfer,,-40.00,PLN,Save,,',
          '2019-06-02T08:00:00+00:00,Everyday,Outgoing Transfer,,-25.00,PLN,Fx,,',
        ]),
      },
      {
        name: 'savings.csv',
        text: csv(['2019-06-01T08:00:01+00:00,Savings,Incoming Transfer,,40.00,PLN,Save,,']),
      },
      {
        name: 'travel.csv',
        text: csv(['2019-06-02T08:00:00+00:00,Travel,Incoming Transfer,,6.00,EUR,Fx,,']),
      },
    ])
    const result = importSpendeeRows(sql, parsed.rows)
    assert.equal(result.pairedTransfers, 1)
    assert.equal(result.unpaired, 2)
    const txns = listTxns(sql)
    assert.equal(txns.filter((t) => t.kind === 'transfer').length, 1)
    assert.equal(txns.filter((t) => t.unpaired_import === 1).length, 2)
  })

  it('is idempotent on re-import and still keeps two identical same-day rows from one export', async () => {
    const { sql } = await openMemoryDb()
    const text = csv([
      '2019-07-01,Everyday,Expense,Food,-4.50,PLN,Coffee,,',
      '2019-07-01,Everyday,Expense,Food,-4.50,PLN,Coffee,,',
      '2019-07-01T11:00:00+00:00,Everyday,Outgoing Transfer,,-30.00,PLN,Move,,',
    ])
    const other = csv(['2019-07-01T11:00:01+00:00,Savings,Incoming Transfer,,30.00,PLN,Move,,'])
    const first = parseSpendeeFiles([
      { name: 'everyday.csv', text },
      { name: 'savings.csv', text: other },
    ])
    const imported = importSpendeeRows(sql, first.rows)
    assert.equal(imported.created, 3)
    assert.equal(listTxns(sql).filter((t) => t.kind === 'expense').length, 2)

    const again = importSpendeeRows(sql, parseSpendeeFiles([
      { name: 'everyday.csv', text },
      { name: 'savings.csv', text: other },
    ]).rows)
    assert.equal(again.created, 0)
    assert.equal(again.skippedDuplicates, 4)
    assert.equal(listTxns(sql).length, 3)

    const overlap = parseSpendeeCsv(
      csv([
        '2019-07-01,Everyday,Expense,Food,-4.50,PLN,Coffee,,',
        '2019-07-01,Everyday,Expense,Food,-4.50,PLN,Coffee,,',
        '2019-07-01,Everyday,Expense,Food,-4.50,PLN,Coffee,,',
      ]),
    )
    const third = importSpendeeRows(sql, overlap.rows)
    assert.equal(third.created, 1)
    assert.equal(third.skippedDuplicates, 2)
    assert.equal(listTxns(sql).filter((t) => t.note === 'Coffee').length, 3)
  })

  it('does not load ledger rows for duplicate checks when the ledger is empty', async () => {
    const { sql } = await openMemoryDb()
    const seen: string[] = []
    const originalAll = sql.all.bind(sql)
    sql.all = ((query: string, params?: (string | number | null)[]) => {
      seen.push(query)
      return originalAll(query, params)
    }) as typeof sql.all

    const parsed = parseSpendeeCsv(csv(['2019-08-01,Everyday,Expense,Food,-4.50,PLN,Coffee,,']))
    const result = importSpendeeRows(sql, parsed.rows)
    assert.equal(result.created, 1)
    assert.equal(
      seen.some((query) => query.includes('FROM transactions t')),
      false,
    )
  })

  it('limits the duplicate lookup to the dates in the current import', async () => {
    const { sql } = await openMemoryDb()
    importSpendeeRows(sql, parseSpendeeCsv(csv(['2018-01-01,Everyday,Expense,Food,-9.00,PLN,Old,,'])).rows)

    const seen: { query: string; params: (string | number | null)[] }[] = []
    const originalAll = sql.all.bind(sql)
    sql.all = ((query: string, params: (string | number | null)[] = []) => {
      seen.push({ query, params })
      return originalAll(query, params)
    }) as typeof sql.all

    const parsed = parseSpendeeCsv(csv(['2019-08-02,Everyday,Expense,Food,-4.50,PLN,Coffee,,']))
    importSpendeeRows(sql, parsed.rows)
    const lookup = seen.find((entry) => entry.query.includes('FROM transactions t'))
    assert.ok(lookup)
    assert.match(lookup.query, /t\.date >= \? AND t\.date <= \?/)
    assert.deepEqual(lookup.params, ['2019-08-02', '2019-08-02'])
    assert.equal(listTxns(sql).length, 2)
  })
})

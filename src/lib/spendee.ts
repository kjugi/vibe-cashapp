import { detectCsvDelimiter, parseCsv, type CsvDelimiter } from './csv'
import { toISODate } from './period'

export type SpendeeRow = {
  date: string
  timestampMs: number
  wallet: string
  type: string
  category: string
  amount: number
  signedAmount: number
  currency: string
  note: string
  file: string
  line: number
}

export type SpendeeIssue = {
  file: string
  line: number
  reason: string
}

export type SpendeeParseResult = {
  rows: SpendeeRow[]
  skippedZero: number
  skippedInvalid: number
  issues: SpendeeIssue[]
}

export type SpendeeFile = {
  name: string
  text: string
}

export type PlannedSpendeeTxn =
  | {
      kind: 'income' | 'expense'
      date: string
      amount: number
      note: string
      wallet: string
      currency: string
      category: string
      unpaired: boolean
    }
  | {
      kind: 'transfer'
      date: string
      amount: number
      note: string
      fromWallet: string
      fromCurrency: string
      toWallet: string
      toCurrency: string
    }

export type SpendeePlan = {
  planned: PlannedSpendeeTxn[]
  pairedTransfers: number
  unpairedTransfers: number
}

const TRANSFER_PAIR_WINDOW_MS = 36 * 60 * 60 * 1000

function headerIndex(headers: string[], ...names: string[]): number {
  const lower = headers.map((h) => h.trim().toLowerCase())
  for (const name of names) {
    const i = lower.indexOf(name.toLowerCase())
    if (i >= 0) return i
  }
  return -1
}

function localMidnightMs(isoDate: string): number {
  const [y, m, d] = isoDate.split('-').map(Number)
  return new Date(y, m - 1, d).getTime()
}

/**
 * Date-only values stay on that calendar day.
 * Timestamps with a time or offset are converted to the device local calendar date
 * via `toISODate` (local year/month/day of that instant).
 */
export function toSpendeeLocalDate(raw: string): { date: string; timestampMs: number } {
  const trimmed = raw.trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return { date: trimmed, timestampMs: localMidnightMs(trimmed) }
  }
  const parsed = new Date(trimmed)
  if (!Number.isNaN(parsed.getTime())) {
    return { date: toISODate(parsed), timestampMs: parsed.getTime() }
  }
  const m = trimmed.match(/^(\d{4}-\d{2}-\d{2})/)
  if (m) return { date: m[1], timestampMs: localMidnightMs(m[1]) }
  throw new Error(`Could not parse Spendee date: ${raw}`)
}

function stripAmountNoise(raw: string): string {
  return raw.trim().replace(/[\s\u00A0\u202F]/g, '')
}

function lastIndexOfAny(text: string, chars: string[]): number {
  let best = -1
  for (const ch of chars) {
    const i = text.lastIndexOf(ch)
    if (i > best) best = i
  }
  return best
}

function digitsOnly(text: string): boolean {
  return /^\d+$/.test(text)
}

/**
 * Parse a Spendee amount into signed minor units (cents).
 * High-precision fractions are rounded to 2 decimal places.
 */
export function parseSpendeeAmount(raw: string, delimiter: CsvDelimiter = ','): number {
  let text = stripAmountNoise(String(raw))
  if (!text) throw new Error(`Could not parse amount: ${raw}`)

  let sign = 1
  if (text.startsWith('+')) text = text.slice(1)
  else if (text.startsWith('-') || text.startsWith('−')) {
    sign = -1
    text = text.slice(1)
  }
  if (!text) throw new Error(`Could not parse amount: ${raw}`)

  const hasComma = text.includes(',')
  const hasDot = text.includes('.')
  let whole = text
  let frac = ''

  if (hasComma && hasDot) {
    const decimalAt = lastIndexOfAny(text, [',', '.'])
    whole = text.slice(0, decimalAt).replace(/[.,]/g, '')
    frac = text.slice(decimalAt + 1)
  } else if (hasComma || hasDot) {
    const sep = hasComma ? ',' : '.'
    const parts = text.split(sep)
    const last = parts[parts.length - 1] ?? ''
    const commaDecimal = delimiter !== ','
    const unambiguousCommaDecimal = hasComma && last.length > 0 && last.length !== 3
    const groupedThousands =
      parts.length > 1 && parts.slice(1).every((p) => p.length === 3) && digitsOnly(parts[0] ?? '')

    if (parts.length > 2) {
      if (!parts.slice(1).every((p) => p.length === 3)) {
        throw new Error(`Could not parse amount: ${raw}`)
      }
      whole = parts.join('')
    } else if (hasDot) {
      whole = parts[0] ?? ''
      frac = last
    } else if (commaDecimal || unambiguousCommaDecimal) {
      whole = parts[0] ?? ''
      frac = last
    } else if (groupedThousands) {
      whole = parts.join('')
    } else {
      whole = parts[0] ?? ''
      frac = last
    }
  }

  if (!digitsOnly(whole || '0') || (frac && !digitsOnly(frac))) {
    throw new Error(`Could not parse amount: ${raw}`)
  }

  const major = Number(`${whole || '0'}.${frac || '0'}`)
  if (!Number.isFinite(major)) throw new Error(`Could not parse amount: ${raw}`)
  return sign * Math.round(major * 100)
}

function emptyParse(): SpendeeParseResult {
  return { rows: [], skippedZero: 0, skippedInvalid: 0, issues: [] }
}

function mergeParse(into: SpendeeParseResult, extra: SpendeeParseResult): SpendeeParseResult {
  into.rows.push(...extra.rows)
  into.skippedZero += extra.skippedZero
  into.skippedInvalid += extra.skippedInvalid
  into.issues.push(...extra.issues)
  return into
}

export function parseSpendeeCsv(text: string, file = 'import.csv'): SpendeeParseResult {
  const result = emptyParse()
  const delimiter = detectCsvDelimiter(text)
  const table = parseCsv(text, delimiter)
  if (table.length < 1) {
    result.skippedInvalid += 1
    result.issues.push({ file, line: 1, reason: 'CSV is empty.' })
    return result
  }
  const headers = table[0]
  const iDate = headerIndex(headers, 'Date')
  const iWallet = headerIndex(headers, 'Wallet')
  const iType = headerIndex(headers, 'Type')
  const iCat = headerIndex(headers, 'Category name', 'Category')
  const iAmt = headerIndex(headers, 'Amount')
  const iCur = headerIndex(headers, 'Currency')
  const iNote = headerIndex(headers, 'Note')
  if ([iDate, iWallet, iType, iAmt, iCur].some((i) => i < 0)) {
    result.skippedInvalid += 1
    result.issues.push({
      file,
      line: 1,
      reason: 'CSV is missing Spendee columns. Need Date, Wallet, Type, Amount, Currency.',
    })
    return result
  }

  for (let r = 1; r < table.length; r += 1) {
    const cols = table[r]
    const line = r + 1
    const wallet = (cols[iWallet] ?? '').trim()
    const type = (cols[iType] ?? '').trim()
    const category = (iCat >= 0 ? cols[iCat] ?? '' : '').trim()
    const currency = ((cols[iCur] ?? '').trim() || 'PLN').toUpperCase()
    const note = (iNote >= 0 ? cols[iNote] ?? '' : '').trim()
    try {
      if (!wallet) throw new Error('Wallet is missing.')
      if (!type) throw new Error('Type is missing.')
      const canonicalType = canonicalSpendeeType(type)
      if (!canonicalType) throw new Error(`Unknown type: ${type}`)
      if (!/^[A-Z]{3}$/.test(currency)) throw new Error(`Currency is invalid: ${currency}`)
      const { date, timestampMs } = toSpendeeLocalDate(cols[iDate] ?? '')
      const signedAmount = parseSpendeeAmount(cols[iAmt] ?? '', delimiter)
      if (signedAmount === 0) {
        result.skippedZero += 1
        continue
      }
      result.rows.push({
        date,
        timestampMs,
        wallet,
        type: canonicalType,
        category,
        amount: Math.abs(signedAmount),
        signedAmount,
        currency,
        note,
        file,
        line,
      })
    } catch (err) {
      result.skippedInvalid += 1
      result.issues.push({
        file,
        line,
        reason: err instanceof Error ? err.message : String(err),
      })
    }
  }
  return result
}

export function parseSpendeeFiles(files: SpendeeFile[]): SpendeeParseResult {
  const merged = emptyParse()
  if (files.length === 0) {
    merged.skippedInvalid += 1
    merged.issues.push({ file: '', line: 0, reason: 'No CSV files selected.' })
    return merged
  }
  for (const file of files) {
    mergeParse(merged, parseSpendeeCsv(file.text, file.name))
  }
  return merged
}

const TYPE_ALIASES: Record<string, string> = {
  income: 'Income',
  expense: 'Expense',
  'outgoing transfer': 'Outgoing Transfer',
  'incoming transfer': 'Incoming Transfer',
}

export function canonicalSpendeeType(type: string): string | null {
  return TYPE_ALIASES[type.trim().toLowerCase()] ?? null
}

function isOutgoing(row: SpendeeRow): boolean {
  return row.type === 'Outgoing Transfer'
}

function isIncoming(row: SpendeeRow): boolean {
  return row.type === 'Incoming Transfer'
}

function isIncome(row: SpendeeRow): boolean {
  return row.type === 'Income'
}

function isExpense(row: SpendeeRow): boolean {
  return row.type === 'Expense'
}

function defaultCategory(kind: 'income' | 'expense', category: string): string {
  if (category) return category
  return kind === 'income' ? 'Other income' : 'Other'
}

function unpairedNote(row: SpendeeRow): string {
  return row.note || 'Unpaired Spendee transfer'
}

export function planSpendeeImport(rows: SpendeeRow[]): SpendeePlan {
  type Transferish = SpendeeRow & { used?: boolean }
  const outgoing: Transferish[] = []
  const incoming: Transferish[] = []
  const planned: PlannedSpendeeTxn[] = []

  for (const row of rows) {
    if (isOutgoing(row)) outgoing.push(row)
    else if (isIncoming(row)) incoming.push(row)
    else if (isIncome(row) || isExpense(row)) {
      const kind = isIncome(row) ? 'income' : 'expense'
      planned.push({
        kind,
        date: row.date,
        amount: row.amount,
        note: row.note,
        wallet: row.wallet,
        currency: row.currency,
        category: defaultCategory(kind, row.category),
        unpaired: false,
      })
    }
  }

  type Candidate = { out: Transferish; inn: Transferish; delta: number }
  const candidates: Candidate[] = []
  for (const out of outgoing) {
    for (const inn of incoming) {
      if (out.currency !== inn.currency) continue
      if (out.amount !== inn.amount) continue
      if (out.wallet.toLowerCase() === inn.wallet.toLowerCase()) continue
      if (out.signedAmount > 0 || inn.signedAmount < 0) continue
      const delta = Math.abs(out.timestampMs - inn.timestampMs)
      if (delta > TRANSFER_PAIR_WINDOW_MS) continue
      candidates.push({ out, inn, delta })
    }
  }
  candidates.sort((a, b) => a.delta - b.delta || a.out.timestampMs - b.out.timestampMs)

  let pairedTransfers = 0
  for (const candidate of candidates) {
    if (candidate.out.used || candidate.inn.used) continue
    candidate.out.used = true
    candidate.inn.used = true
    planned.push({
      kind: 'transfer',
      date: candidate.out.date,
      amount: candidate.out.amount,
      note: candidate.out.note || candidate.inn.note,
      fromWallet: candidate.out.wallet,
      fromCurrency: candidate.out.currency,
      toWallet: candidate.inn.wallet,
      toCurrency: candidate.inn.currency,
    })
    pairedTransfers += 1
  }

  let unpairedTransfers = 0
  for (const out of outgoing.filter((r) => !r.used)) {
    planned.push({
      kind: 'expense',
      date: out.date,
      amount: out.amount,
      note: unpairedNote(out),
      wallet: out.wallet,
      currency: out.currency,
      category: defaultCategory('expense', out.category),
      unpaired: true,
    })
    unpairedTransfers += 1
  }
  for (const inn of incoming.filter((r) => !r.used)) {
    planned.push({
      kind: 'income',
      date: inn.date,
      amount: inn.amount,
      note: unpairedNote(inn),
      wallet: inn.wallet,
      currency: inn.currency,
      category: defaultCategory('income', inn.category),
      unpaired: true,
    })
    unpairedTransfers += 1
  }

  return { planned, pairedTransfers, unpairedTransfers }
}

export type CsvDelimiter = ',' | ';' | '\t'

const DELIMITERS: CsvDelimiter[] = [',', ';', '\t']

function stripBom(text: string): string {
  return text.replace(/^\uFEFF/, '')
}

function countUnquoted(line: string, delimiter: CsvDelimiter): number {
  let count = 0
  let quoted = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') {
        i += 1
        continue
      }
      quoted = !quoted
      continue
    }
    if (!quoted && ch === delimiter) count += 1
  }
  return count
}

function firstRecord(text: string): string {
  const src = stripBom(text)
  let quoted = false
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]
    if (ch === '"') {
      if (quoted && src[i + 1] === '"') {
        i += 1
        continue
      }
      quoted = !quoted
      continue
    }
    if (!quoted && (ch === '\n' || ch === '\r')) return src.slice(0, i)
  }
  return src
}

/** Pick `,`, `;`, or tab from the header row. Defaults to comma. */
export function detectCsvDelimiter(text: string): CsvDelimiter {
  const header = firstRecord(text)
  let best: CsvDelimiter = ','
  let bestCount = -1
  for (const delimiter of DELIMITERS) {
    const count = countUnquoted(header, delimiter)
    if (count > bestCount) {
      best = delimiter
      bestCount = count
    }
  }
  return bestCount > 0 ? best : ','
}

export function parseCsv(text: string, delimiter: CsvDelimiter = ','): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let i = 0
  let quoted = false
  const src = stripBom(text)
  while (i < src.length) {
    const ch = src[i]
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"'
          i += 2
          continue
        }
        quoted = false
        i += 1
        continue
      }
      cell += ch
      i += 1
      continue
    }
    if (ch === '"') {
      quoted = true
      i += 1
      continue
    }
    if (ch === delimiter) {
      row.push(cell)
      cell = ''
      i += 1
      continue
    }
    if (ch === '\n') {
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
      i += 1
      continue
    }
    if (ch === '\r') {
      i += 1
      continue
    }
    cell += ch
    i += 1
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell)
    rows.push(row)
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ''))
}

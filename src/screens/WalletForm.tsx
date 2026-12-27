import { useEffect, useState, type FormEvent } from 'react'
import { useDb } from '../state/DbContext'
import { go } from '../lib/route'
import { formatAmount, parseAmount } from '../lib/money'
import { todayISO } from '../lib/period'
import type { WalletOpening } from '../db/types'

const CURRENCIES = ['PLN', 'CZK', 'EUR', 'USD', 'GBP', 'HUF', 'CHF']

function amountInput(minor: number): string {
  return (minor / 100).toFixed(2)
}

export function WalletForm({ id }: { id: string }) {
  const { api, snapshot, refresh } = useDb()
  const existing = id !== 'new' ? snapshot?.wallets.find((w) => w.id === id) : undefined
  const existingId = existing?.id
  const [name, setName] = useState(existing?.name ?? '')
  const [currency, setCurrency] = useState(existing?.currency ?? 'PLN')
  const [opening, setOpening] = useState('')
  const [openingDate, setOpeningDate] = useState(todayISO())
  const [actual, setActual] = useState('')
  const [openingState, setOpeningState] = useState<WalletOpening | null>(null)
  const [openingReady, setOpeningReady] = useState(id === 'new')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const locale = navigator.language

  useEffect(() => {
    if (!existingId) return
    let cancelled = false
    api
      .walletOpening(existingId, todayISO())
      .then((state) => {
        if (cancelled) return
        setOpeningState(state)
        setOpening(state.amount === 0 ? '' : amountInput(state.amount))
        setOpeningDate(state.date ?? state.suggestedDate)
        setOpeningReady(true)
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      })
    return () => {
      cancelled = true
    }
  }, [api, existingId])

  async function onSubmit(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      if (existing) {
        await api.updateWallet(existing.id, name, currency)
        const today = todayISO()
        if (actual.trim()) {
          const target = parseAmount(actual)
          if (target === null) throw new Error('Actual balance is invalid.')
          await api.reconcileWallet(existing.id, target, today, openingDate)
        } else {
          const amt = opening.trim() ? parseAmount(opening) : 0
          if (opening.trim() && amt === null) throw new Error('Opening amount is invalid.')
          await api.setOpeningBalance(existing.id, amt ?? 0, openingDate, today)
        }
        await refresh()
        go(`/wallets/${existing.id}`)
      } else {
        const amt = opening.trim() ? parseAmount(opening) : 0
        if (opening.trim() && (amt === null || amt < 0)) throw new Error('Opening amount is invalid.')
        const wallet = await api.createWallet({
          name,
          currency,
          openingAmount: amt || undefined,
          openingDate,
        })
        await refresh()
        go(`/wallets/${wallet.id}`)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  async function archive() {
    if (!existing) return
    if (!confirm('Hide this wallet from the list? Transactions stay in the file.')) return
    await api.archiveWallet(existing.id)
    await refresh()
    go('/')
  }

  return (
    <form className="stack" onSubmit={onSubmit}>
      <div className="topbar">
        <button type="button" className="icon-btn" onClick={() => history.back()}>
          ←
        </button>
        <h2>{existing ? 'Edit wallet' : 'New wallet'}</h2>
      </div>
      <label className="field">
        <span>Name</span>
        <input value={name} onChange={(e) => setName(e.target.value)} required placeholder="Checking" />
      </label>
      <label className="field">
        <span>Currency</span>
        <select value={currency} onChange={(e) => setCurrency(e.target.value)}>
          {CURRENCIES.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
      </label>
      {!existing && (
        <>
          <label className="field">
            <span>Opening balance (optional)</span>
            <input inputMode="decimal" value={opening} onChange={(e) => setOpening(e.target.value)} placeholder="0" />
          </label>
          <label className="field">
            <span>Opening date</span>
            <input type="date" value={openingDate} onChange={(e) => setOpeningDate(e.target.value)} />
          </label>
        </>
      )}
      {existing && (
        <>
          {openingState && (
            <div className="card">
              <div className="label muted">Running balance</div>
              <div className="amount">{formatAmount(openingState.runningBalance, existing.currency, locale)}</div>
            </div>
          )}
          <label className="field">
            <span>Opening balance</span>
            <input
              inputMode="decimal"
              value={opening}
              onChange={(e) => setOpening(e.target.value)}
              placeholder="0"
            />
          </label>
          <label className="field">
            <span>Opening date</span>
            <input type="date" value={openingDate} onChange={(e) => setOpeningDate(e.target.value)} />
          </label>
          <p className="muted" style={{ margin: 0 }}>
            Opening balance is kept out of monthly cash flow and spending. The default date sits before this
            wallet&apos;s first transaction.
          </p>
          <label className="field">
            <span>Actual current balance (optional)</span>
            <input
              inputMode="decimal"
              value={actual}
              onChange={(e) => setActual(e.target.value)}
              placeholder="Leave empty to save the opening amount"
            />
          </label>
          <p className="muted" style={{ margin: 0 }}>
            Enter the real balance to reconcile. Cashbook will replace the opening amount so the running total
            matches.
          </p>
        </>
      )}
      {error && <div className="error">{error}</div>}
      <button className="primary" disabled={busy || !openingReady} type="submit">
        Save
      </button>
      {existing && (
        <button type="button" className="danger" onClick={() => void archive()}>
          Archive wallet
        </button>
      )}
    </form>
  )
}

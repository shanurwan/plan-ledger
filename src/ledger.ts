import { randomUUID } from 'node:crypto'
import { tx, type Db } from './db.ts'
import { cost, type Price, type Route, type Usage } from './plans.ts'

export const MAX_RUNS = 3
export const RETRY_WINDOW = 10 * 60_000

export type Outcome = 'completed' | 'stopped' | 'cut' | 'refused' | 'no_reply' | 'crashed'
// reported: the provider's own count. estimated: ours, from the text we saw. none: nothing was generated.
export type UsageSource = 'reported' | 'estimated' | 'none'

export type Reserve = { account: string; key: string; bodyHash: string; period: number; limit: number; stopAllowance: number; now: number }
export type Reserved =
  | { ok: true; id: string }
  | { ok: false; code: 'budget_reached' | 'key_in_use' | 'key_body_mismatch' | 'key_spent' }

type RequestRow = {
  id: string; body_hash: string; state: string; held: number; charged: number
  runs: number; created_at: number; period_start: number; account_id: string
}

/** Amounts are kept apart on purpose: too high in one place must not hide too low in another. */
export type Reconciled = {
  billed: number
  matched: number
  differed: number
  /** How much lower, and how much higher, our record was than the bill. */
  under: number
  over: number
  /** Lines on the bill with no attempt: the process died before it saved the provider's id. */
  untraced: string[]
  untracedCost: number
}

export class Ledger {
  readonly db: Db
  constructor(db: Db) {
    this.db = db
  }

  /**
   * Holds budget before a provider is called. `price` gets the room left and returns what to hold,
   * or null when the answer does not fit. The read and the hold are one transaction, so parallel
   * requests cannot both take the last of a budget.
   *
   * A repeated key is a retry of an answer whose reply was lost. The text is not stored, so it has to be
   * generated again: we pay twice and the user pays once. MAX_RUNS and RETRY_WINDOW bound what that costs.
   *
   * Stopping an answer late, again and again, would use hidden reasoning without paying for it. What that
   * costs us beyond stopAllowance is taken off the room, so a plan can never cost much more than its budget.
   */
  reserve(r: Reserve, price: (room: number) => number | null): Reserved {
    return tx(this.db, (): Reserved => {
      const old = this.db.prepare('SELECT * FROM requests WHERE account_id = ? AND idem_key = ?')
        .get(r.account, r.key) as RequestRow | undefined
      if (old) {
        if (old.body_hash !== r.bodyHash) return { ok: false, code: 'key_body_mismatch' }
        if (old.state === 'open') return { ok: false, code: 'key_in_use' }
        if (old.runs >= MAX_RUNS || r.now - old.created_at > RETRY_WINDOW) return { ok: false, code: 'key_spent' }
      }
      // A retry stays in the period of the first try, so a renewal in between cannot charge it twice.
      const period = old?.period_start ?? r.period
      this.db.prepare('INSERT OR IGNORE INTO budgets (account_id, period_start) VALUES (?, ?)').run(r.account, period)
      const b = this.db.prepare('SELECT spent, held, stop_loss FROM budgets WHERE account_id = ? AND period_start = ?')
        .get(r.account, period) as { spent: number; held: number; stop_loss: number }
      const already = old?.charged ?? 0
      const want = price(r.limit - b.spent - b.held - Math.max(0, b.stop_loss - r.stopAllowance) + already)
      if (want === null) return { ok: false, code: 'budget_reached' }
      const held = Math.max(0, want - already)
      this.db.prepare('UPDATE budgets SET held = held + ? WHERE account_id = ? AND period_start = ?')
        .run(held, r.account, period)
      if (old) {
        this.db.prepare("UPDATE requests SET state = 'open', held = ?, runs = runs + 1, settled_at = NULL WHERE id = ?")
          .run(held, old.id)
        return { ok: true, id: old.id }
      }
      const id = randomUUID()
      this.db.prepare(`INSERT INTO requests (id, account_id, idem_key, body_hash, period_start, state, held, created_at)
        VALUES (?, ?, ?, ?, ?, 'open', ?, ?)`).run(id, r.account, r.key, r.bodyHash, period, held, r.now)
      return { ok: true, id }
    })
  }

  /** Written before the provider is called, so a crash leaves a trace of the call. */
  startAttempt(requestId: string, route: Route, atLeast: Usage, now: number): number {
    const row = this.db.prepare(`INSERT INTO attempts
      (request_id, provider, model, outcome, usage_source, input_tokens, output_tokens, cost, started_at)
      VALUES (?, ?, ?, 'crashed', 'estimated', ?, ?, ?, ?)`)
      .run(requestId, route.provider, route.model, atLeast.input, atLeast.output, cost(atLeast, route.price), now)
    return Number(row.lastInsertRowid)
  }

  /** The provider's id for the answer, saved at once: it is what finds the call on the provider's bill. */
  nameAttempt(id: number, ref: string): void {
    this.db.prepare('UPDATE OR IGNORE attempts SET provider_ref = ? WHERE id = ?').run(ref, id)
  }

  endAttempt(id: number, outcome: Outcome, source: UsageSource, usage: Usage, price: Price, now: number): void {
    this.db.prepare(`UPDATE attempts SET outcome = ?, usage_source = ?, input_tokens = ?, output_tokens = ?,
      cost = ?, ended_at = ? WHERE id = ?`)
      .run(outcome, source, usage.input, usage.output, cost(usage, price), now, id)
  }

  /**
   * Releases the hold and charges the user. Safe to call twice: only an open request is charged.
   * stopLoss is what a stopped answer cost us beyond the charge, as far as we know yet.
   */
  settle(requestId: string, charge: number, stopLoss: number, now: number): void {
    tx(this.db, () => {
      const r = this.db.prepare("SELECT * FROM requests WHERE id = ? AND state = 'open'")
        .get(requestId) as RequestRow | undefined
      if (!r) return
      // Never more than was held. If a provider reports more than we asked it for, that is our loss.
      const charged = Math.min(Math.max(charge, r.charged), r.charged + r.held)
      this.db.prepare('UPDATE budgets SET held = held - ?, spent = spent + ?, stop_loss = stop_loss + ? WHERE account_id = ? AND period_start = ?')
        .run(r.held, charged - r.charged, stopLoss, r.account_id, r.period_start)
      this.db.prepare("UPDATE requests SET state = 'settled', held = 0, charged = ?, settled_at = ? WHERE id = ?")
        .run(charged, now, requestId)
    })
  }

  /**
   * After a crash: give back every hold, and the try as well, because the crash was ours.
   * Only safe when no other process is serving this database.
   */
  recover(now: number): number {
    const open = this.db.prepare("SELECT id FROM requests WHERE state = 'open'").all() as { id: string }[]
    const giveBack = this.db.prepare('UPDATE requests SET runs = runs - 1 WHERE id = ?')
    for (const r of open) {
      this.settle(r.id, 0, 0, now)
      giveBack.run(r.id)
    }
    return open.length
  }

  /**
   * Sets each attempt against the provider's own bill, the only proof of what a stopped answer cost.
   * Needs a bill with a line for each answer. The user's charge never goes up afterwards; what a stopped
   * answer turned out to cost is added to the account's stop_loss. Running it again changes nothing.
   */
  reconcile(provider: string, bill: { ref: string; cost: number }[]): Reconciled {
    return tx(this.db, () => {
      const find = this.db.prepare('SELECT id, request_id, outcome, cost, billed FROM attempts WHERE provider = ? AND provider_ref = ?')
      const set = this.db.prepare('UPDATE attempts SET billed = ? WHERE id = ?')
      const addLoss = this.db.prepare(`UPDATE budgets SET stop_loss = stop_loss + ?
        WHERE (account_id, period_start) = (SELECT account_id, period_start FROM requests WHERE id = ?)`)
      const out: Reconciled = { billed: 0, matched: 0, differed: 0, under: 0, over: 0, untraced: [], untracedCost: 0 }
      for (const line of bill) {
        out.billed += line.cost
        const a = find.get(provider, line.ref) as
          { id: number; request_id: string; outcome: Outcome; cost: number; billed: number | null } | undefined
        if (!a) {
          out.untraced.push(line.ref)
          out.untracedCost += line.cost
          continue
        }
        if (a.cost === line.cost) out.matched++
        else out.differed++
        out.under += Math.max(0, line.cost - a.cost)
        out.over += Math.max(0, a.cost - line.cost)
        if (a.outcome === 'stopped') addLoss.run(line.cost - (a.billed ?? a.cost), a.request_id)
        set.run(line.cost, a.id)
      }
      return out
    })
  }
}

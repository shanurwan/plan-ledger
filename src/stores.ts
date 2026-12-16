import { createHmac, timingSafeEqual } from 'node:crypto'
import { tx, type Db } from './db.ts'
import { isPlan, PLANS, UNPAID_SHARE, type Plan } from './plans.ts'

export type Store = 'stripe' | 'apple' | 'google'
// active: may use the plan. unpaid: the store is still retrying the card. ended: no access.
export type Status = 'active' | 'unpaid' | 'ended'
export type Subscription = {
  account: string; plan: Plan; status: Status; periodStart: number; periodEnd: number
  /** Google gives a changed subscription a new purchase token and names the one it replaces. */
  replaces?: string
}
export type Notice = { store: Store; eventId: string; storeId: string }
/** Reads the subscription as it is now from the store's API. */
export type Fetcher = (store: Store, storeId: string) => Promise<Subscription>
export type Entitlement =
  | { plan: null; paidTwice: false }
  | { plan: Plan; budget: number; periodStart: number; store: Store; paidTwice: boolean }

export const UNPAID_GRACE = 3 * 86_400_000
export const LATE_RENEWAL = 6 * 3_600_000

type Row = { store: Store; store_id: string; plan: Plan; status: Status; period_start: number; period_end: number; unpaid_since: number | null }

export class Stores {
  readonly db: Db
  readonly fetch: Fetcher
  #queues = new Map<string, Promise<unknown>>()
  constructor(db: Db, fetch: Fetcher) {
    this.db = db
    this.fetch = fetch
  }

  /**
   * Stores send events late, twice and out of order, so an event is only a hint that something changed.
   * The state always comes from the store's API. An event counts as handled only after that state is saved:
   * if the fetch fails this throws, the webhook answers 500, and the store's retry is not taken for a duplicate.
   */
  async notice(n: Notice, now: number): Promise<'applied' | 'duplicate'> {
    this.db.prepare('INSERT OR IGNORE INTO store_events (store, event_id, store_id, received_at) VALUES (?, ?, ?, ?)')
      .run(n.store, n.eventId, n.storeId, now)
    return this.#inTurn(`${n.store}:${n.storeId}`, async () => {
      const row = this.db.prepare('SELECT processed_at FROM store_events WHERE store = ? AND event_id = ?')
        .get(n.store, n.eventId) as { processed_at: number | null }
      if (row.processed_at !== null) return 'duplicate'
      await this.#refresh(n.store, n.storeId, now)
      this.db.prepare('UPDATE store_events SET processed_at = ? WHERE store = ? AND event_id = ?')
        .run(now, n.store, n.eventId)
      return 'applied'
    })
  }

  /** Re-reads subscriptions whose period is over but which no event has renewed or ended. */
  async catchUp(now: number): Promise<{ read: number; failed: { store: Store; storeId: string; error: unknown }[] }> {
    const late = this.db.prepare("SELECT store, store_id FROM subscriptions WHERE status != 'ended' AND period_end <= ?")
      .all(now) as Pick<Row, 'store' | 'store_id'>[]
    const out: Awaited<ReturnType<Stores['catchUp']>> = { read: 0, failed: [] }
    for (const s of late) {
      try {
        await this.#inTurn(`${s.store}:${s.store_id}`, () => this.#refresh(s.store, s.store_id, now))
        out.read++
      } catch (error) {
        // One subscription we cannot read must not hold up everyone behind it.
        out.failed.push({ store: s.store, storeId: s.store_id, error })
      }
    }
    return out
  }

  // One read at a time for each subscription, or a slow old read could overwrite a newer one.
  #inTurn<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.#queues.get(key) ?? Promise.resolve()).then(fn, fn)
    this.#queues.set(key, run)
    const clear = () => {
      if (this.#queues.get(key) === run) this.#queues.delete(key)
    }
    run.then(clear, clear)
    return run
  }

  async #refresh(store: Store, storeId: string, now: number): Promise<void> {
    const s = await this.fetch(store, storeId)
    tx(this.db, () => {
      this.db.prepare(`INSERT INTO subscriptions
        (store, store_id, account_id, plan, status, period_start, period_end, replaces, unpaid_since, checked_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (store, store_id) DO UPDATE SET account_id = excluded.account_id, plan = excluded.plan,
          status = excluded.status, period_start = excluded.period_start, period_end = excluded.period_end,
          replaces = excluded.replaces,
          unpaid_since = CASE WHEN excluded.unpaid_since IS NULL THEN NULL ELSE coalesce(unpaid_since, excluded.unpaid_since) END,
          checked_at = excluded.checked_at`)
        .run(store, storeId, s.account, s.plan, s.status, s.periodStart, s.periodEnd, s.replaces ?? null, s.status === 'unpaid' ? now : null, now)
    })
  }

  /** One answer to "what may this account use", whichever stores it paid in. */
  entitlement(account: string, now: number): Entitlement {
    // A replaced purchase is left out whichever of the two events arrived first.
    const rows = this.db.prepare(`SELECT * FROM subscriptions AS s
      WHERE account_id = ? AND status != 'ended' AND NOT EXISTS (
        SELECT 1 FROM subscriptions AS newer
        WHERE newer.account_id = s.account_id AND newer.store = s.store AND newer.replaces = s.store_id)`)
      .all(account) as Row[]
    const live = rows.filter((r) => r.status === 'active'
      ? now < r.period_end + LATE_RENEWAL // the renewal event can be late; the customer has paid
      : now < (r.unpaid_since ?? 0) + UNPAID_GRACE)
    live.sort((a, b) => PLANS[b.plan].rank - PLANS[a.plan].rank || a.period_start - b.period_start)
    const best = live[0]
    if (!best) return { plan: null, paidTwice: false }
    // A renewal nobody has paid for yet opens only a small part of the new budget. A payment that fails in the
    // middle of a period, such as for an upgrade, leaves the period that was paid for alone.
    const renewalUnpaid = best.unpaid_since !== null && best.unpaid_since - best.period_start < UNPAID_GRACE
    const budget = Math.round(PLANS[best.plan].budget * (renewalUnpaid ? UNPAID_SHARE : 1))
    return { plan: best.plan, budget, periodStart: best.period_start, store: best.store, paidTwice: live.length > 1 }
  }
}

/** Checks a Stripe-Signature header against the raw body, as Stripe documents it. */
export function stripeSigned(raw: string, header: string, secret: string, now: number, tolerance = 300): boolean {
  const parts = header.split(',').map((p) => p.trim().split('='))
  const t = parts.find(([k]) => k === 't')?.[1]
  if (!t || !(Math.abs(now / 1000 - Number(t)) <= tolerance)) return false
  const want = createHmac('sha256', secret).update(`${t}.${raw}`).digest()
  return parts.some(([k, v]) => {
    if (k !== 'v1' || !v) return false
    const got = Buffer.from(v, 'hex')
    return got.length === want.length && timingSafeEqual(got, want)
  })
}

function plan(v: unknown, status: Status): Plan {
  if (isPlan(v)) return v
  if (status === 'ended') return 'light' // it gives no access, so an old price we no longer know is harmless
  throw new Error(`unknown plan ${String(v)}`)
}

/**
 * Maps a Stripe subscription. Newer API versions keep the period on the item, older ones on the subscription.
 * The plan is read from the price's metadata. A lookup key can be moved to a new price, and then the
 * subscribers who stay on the old price would have none.
 */
export function fromStripe(s: any): Subscription {
  const item = s.items.data[0]
  const status: Status = s.status === 'active' || s.status === 'trialing' ? 'active' : s.status === 'past_due' ? 'unpaid' : 'ended'
  return {
    account: s.metadata.account_id, plan: plan(item.price.metadata.plan, status), status,
    periodStart: (item.current_period_start ?? s.current_period_start) * 1000,
    periodEnd: (item.current_period_end ?? s.current_period_end) * 1000,
  }
}

/** Maps App Store Server API data: the subscription status, the decoded transaction and the decoded renewal info. */
export function fromApple(code: number, t: any, renewal: any = {}): Subscription {
  // 1 active, 2 expired, 3 billing retry, 4 billing grace period, 5 revoked.
  // Apple's own grace period is the one that counts, so a retry outside it gives no access.
  const status: Status = code === 1 || code === 4 ? 'active' : 'ended'
  return {
    account: t.appAccountToken, plan: plan(String(t.productId).split('.').pop(), status), status,
    periodStart: t.purchaseDate, periodEnd: code === 4 ? renewal.gracePeriodExpiresDate : t.expiresDate,
  }
}

/** Maps a Google Play subscriptionsv2 resource, which has the end of the period but not its start. */
export function fromGoogle(s: any, periodStart: number): Subscription {
  const item = s.lineItems[0]
  // CANCELED only means it will not renew: the user keeps what they paid for until it expires.
  const usable = ['SUBSCRIPTION_STATE_ACTIVE', 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD', 'SUBSCRIPTION_STATE_CANCELED']
  const status: Status = usable.includes(s.subscriptionState) ? 'active' : 'ended'
  // An upgrade still waiting for its payment names the purchase it will replace, but has not replaced it yet.
  const pending = String(s.subscriptionState).startsWith('SUBSCRIPTION_STATE_PENDING')
  return {
    account: s.externalAccountIdentifiers.obfuscatedExternalAccountId, plan: plan(item.productId, status), status,
    periodStart, periodEnd: Date.parse(item.expiryTime),
    ...(s.linkedPurchaseToken && !pending && { replaces: s.linkedPurchaseToken }),
  }
}

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openDb } from '../src/db.ts'
import { fromApple, fromGoogle, fromStripe, LATE_RENEWAL, Stores, stripeSigned, UNPAID_GRACE, type Subscription } from '../src/stores.ts'
import { PLANS, UNPAID_SHARE } from '../src/plans.ts'
import { signStripe } from './fake.ts'

const DAY = 86_400_000
const T = Date.UTC(2026, 11, 1)
const sub = (o: Partial<Subscription> = {}): Subscription =>
  ({ account: 'acc', plan: 'light', status: 'active', periodStart: T, periodEnd: T + 30 * DAY, ...o })

function setup(state: Record<string, Subscription>) {
  let fetches = 0
  const stores = new Stores(openDb(':memory:'), async (store, id) => {
    fetches++
    const s = state[`${store}:${id}`]
    if (!s) throw new Error('store is down')
    return s
  })
  return { stores, state, fetches: () => fetches }
}

test('a duplicate is skipped, but an event whose handling failed is not a duplicate', async () => {
  const { stores, state, fetches } = setup({})
  const n = { store: 'stripe', eventId: 'e', storeId: 's' } as const
  await assert.rejects(stores.notice(n, T), /store is down/)
  assert.equal(stores.entitlement('acc', T).plan, null)
  state['stripe:s'] = sub()
  assert.equal(await stores.notice(n, T), 'applied')
  assert.equal(await stores.notice(n, T), 'duplicate')
  assert.equal(fetches(), 2)
  assert.equal(stores.entitlement('acc', T).plan, 'light')
})

test('a slow read cannot overwrite a newer one', async () => {
  let current = sub({ plan: 'light' })
  let wait = 30
  const stores = new Stores(openDb(':memory:'), async () => {
    const seen = current
    const ms = wait
    wait = 0
    await new Promise((r) => setTimeout(r, ms))
    return seen
  })
  const first = stores.notice({ store: 'stripe', eventId: 'e1', storeId: 's' }, T)
  await new Promise((r) => setTimeout(r, 5))
  current = sub({ plan: 'max' })
  await Promise.all([first, stores.notice({ store: 'stripe', eventId: 'e2', storeId: 's' }, T)])
  assert.equal(stores.entitlement('acc', T).plan, 'max')
})

test('a lost renewal event does not lock out a paying user, and catchUp finds it', async () => {
  const { stores, state } = setup({ 'stripe:s': sub() })
  await stores.notice({ store: 'stripe', eventId: 'e', storeId: 's' }, T)
  const end = T + 30 * DAY
  state['stripe:s'] = sub({ periodStart: end, periodEnd: end + 30 * DAY })
  assert.equal(stores.entitlement('acc', end + 1).plan, 'light')
  assert.equal(stores.entitlement('acc', end + LATE_RENEWAL).plan, null)
  assert.equal((await stores.catchUp(end + 1)).read, 1)
  const e = stores.entitlement('acc', end + LATE_RENEWAL)
  assert.ok(e.plan)
  assert.equal(e.periodStart, end)
})

test('one subscription that cannot be read does not hold up the others', async () => {
  const { stores, state } = setup({ 'stripe:a': sub({ account: 'a' }), 'stripe:b': sub({ account: 'b' }) })
  for (const id of ['a', 'b']) await stores.notice({ store: 'stripe', eventId: id, storeId: id }, T)
  const end = T + 30 * DAY
  delete state['stripe:a']
  state['stripe:b'] = sub({ account: 'b', periodStart: end, periodEnd: end + 30 * DAY })
  const r = await stores.catchUp(end)
  assert.deepEqual([r.read, r.failed.map((f) => f.storeId)], [1, ['a']])
  assert.equal(stores.entitlement('b', end + LATE_RENEWAL).plan, 'light')
})

test('a payment that fails in mid-period keeps the paid budget, for the grace only', async () => {
  const { stores, state } = setup({ 'stripe:s': sub() })
  await stores.notice({ store: 'stripe', eventId: 'e1', storeId: 's' }, T)
  state['stripe:s'] = sub({ status: 'unpaid' })
  const day20 = T + 20 * DAY
  await stores.notice({ store: 'stripe', eventId: 'e2', storeId: 's' }, day20)
  await stores.notice({ store: 'stripe', eventId: 'e3', storeId: 's' }, day20 + DAY) // must not restart the grace
  const e = stores.entitlement('acc', day20 + DAY)
  assert.ok(e.plan)
  assert.equal(e.budget, PLANS.light.budget)
  assert.equal(stores.entitlement('acc', day20 + UNPAID_GRACE).plan, null)
})

test('an unpaid renewal opens a small part of the budget for a short grace', async () => {
  const { stores } = setup({ 'stripe:s': sub({ status: 'unpaid' }) })
  await stores.notice({ store: 'stripe', eventId: 'e', storeId: 's' }, T)
  const e = stores.entitlement('acc', T + UNPAID_GRACE - 1)
  assert.ok(e.plan)
  assert.equal(e.budget, PLANS.light.budget * UNPAID_SHARE)
  assert.equal(stores.entitlement('acc', T + UNPAID_GRACE).plan, null)
})

test('one user paying in two stores gets one plan, the higher one, and is flagged', async () => {
  const { stores, state } = setup({ 'stripe:s': sub(), 'apple:a': sub({ plan: 'pro' }) })
  await stores.notice({ store: 'stripe', eventId: 'e', storeId: 's' }, T)
  await stores.notice({ store: 'apple', eventId: 'n', storeId: 'a' }, T)
  assert.deepEqual(stores.entitlement('acc', T), { plan: 'pro', budget: PLANS.pro.budget, periodStart: T, store: 'apple', paidTwice: true })
  // Apple refunds one of them, then reverses the refund.
  state['apple:a'] = sub({ plan: 'pro', status: 'ended' })
  await stores.notice({ store: 'apple', eventId: 'refund', storeId: 'a' }, T)
  assert.deepEqual(stores.entitlement('acc', T), { plan: 'light', budget: PLANS.light.budget, periodStart: T, store: 'stripe', paidTwice: false })
  state['apple:a'] = sub({ plan: 'pro' })
  await stores.notice({ store: 'apple', eventId: 'refund_reversed', storeId: 'a' }, T)
  assert.equal(stores.entitlement('acc', T).plan, 'pro')
})

test('a Google upgrade replaces the old purchase in either order', async () => {
  for (const order of [['old', 'new'], ['new', 'old']]) {
    const { stores } = setup({ 'google:old': sub(), 'google:new': sub({ plan: 'max', replaces: 'old' }) })
    for (const id of order) await stores.notice({ store: 'google', eventId: id, storeId: id }, T)
    const e = stores.entitlement('acc', T)
    assert.equal(e.plan, 'max')
    assert.equal(e.paidTwice, false)
  }
})

test('store payloads map to the same shape', () => {
  const price = { metadata: { plan: 'pro' }, lookup_key: null }
  const onItem = { status: 'active', metadata: { account_id: 'acc' }, items: { data: [{ price, current_period_start: 10, current_period_end: 20 }] } }
  const onSub = { status: 'past_due', metadata: { account_id: 'acc' }, current_period_start: 10, current_period_end: 20, items: { data: [{ price }] } }
  assert.deepEqual(fromStripe(onItem), { account: 'acc', plan: 'pro', status: 'active', periodStart: 10_000, periodEnd: 20_000 })
  assert.deepEqual(fromStripe(onSub), { account: 'acc', plan: 'pro', status: 'unpaid', periodStart: 10_000, periodEnd: 20_000 })
  const t = { appAccountToken: 'acc', productId: 'app.example.plan.max', purchaseDate: 1, expiresDate: 2 }
  assert.equal(fromApple(1, t).plan, 'max')
  assert.deepEqual([1, 2, 3, 4, 5].map((s) => fromApple(s, t).status), ['active', 'ended', 'ended', 'active', 'ended'])
  assert.equal(fromApple(4, t, { gracePeriodExpiresDate: 9 }).periodEnd, 9)
  const g = {
    subscriptionState: 'SUBSCRIPTION_STATE_CANCELED', externalAccountIdentifiers: { obfuscatedExternalAccountId: 'acc' },
    lineItems: [{ productId: 'light', expiryTime: '2026-12-31T00:00:00Z' }], linkedPurchaseToken: 'old',
  }
  assert.deepEqual(fromGoogle(g, T), { account: 'acc', plan: 'light', status: 'active', periodStart: T, periodEnd: Date.UTC(2026, 11, 31), replaces: 'old' })
  assert.equal(fromGoogle({ ...g, subscriptionState: 'SUBSCRIPTION_STATE_ON_HOLD' }, T).status, 'ended')
  assert.equal(fromGoogle({ ...g, subscriptionState: 'SUBSCRIPTION_STATE_PENDING' }, T).replaces, undefined)
  const odd = { ...onItem, items: { data: [{ price: { metadata: { plan: 'toString' } } }] } }
  assert.throws(() => fromStripe(odd), /unknown plan/)
  assert.equal(fromStripe({ ...odd, status: 'canceled' }).status, 'ended')
})

test('a Stripe signature must match the raw body and be recent', () => {
  const header = signStripe('{"a":1}', 'whsec', T)
  assert.equal(stripeSigned('{"a":1}', header, 'whsec', T), true)
  assert.equal(stripeSigned('{"a":2}', header, 'whsec', T), false)
  assert.equal(stripeSigned('{"a":1}', header, 'other', T), false)
  assert.equal(stripeSigned('{"a":1}', header, 'whsec', T + 301_000), false)
  assert.equal(stripeSigned('{"a":1}', '', 'whsec', T), false)
})

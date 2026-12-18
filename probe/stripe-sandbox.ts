// Runs the subscription rules against Stripe's real API in a sandbox, with a test clock for time.
//   STRIPE_KEY=sk_test_… node probe/stripe-sandbox.ts
// It creates its own prices, customer and subscription, and deletes the clock (and so the customer) at the end.
import { openDb } from '../src/db.ts'
import { PLANS, UNPAID_SHARE } from '../src/plans.ts'
import { fromStripe, Stores, type Entitlement } from '../src/stores.ts'

const key = process.env.STRIPE_KEY
if (!key?.startsWith('sk_test_')) throw new Error('set STRIPE_KEY to a sandbox key (sk_test_…)')

let version = ''
async function stripe(method: string, path: string, form: Record<string, string | number> = {}): Promise<any> {
  const body = new URLSearchParams(Object.entries(form).map(([k, v]) => [k, String(v)]))
  const get = method === 'GET'
  const res = await fetch(`https://api.stripe.com/v1/${path}${get && body.size ? `?${body}` : ''}`, {
    method, headers: { authorization: `Bearer ${key}` }, ...(!get && { body }), signal: AbortSignal.timeout(60_000),
  })
  version = res.headers.get('stripe-version') ?? version
  const json = (await res.json()) as any
  if (!res.ok) throw new Error(`${method} ${path}: ${json.error?.message}`)
  return json
}

const DAY = 86_400
const results: { check: string; ok: boolean; detail: string }[] = []
const check = (name: string, ok: boolean, detail: string) => {
  results.push({ check: name, ok, detail })
  console.log(ok ? 'ok  ' : 'FAIL', name, '·', detail)
}
const show = (e: Entitlement) => (e.plan ? `${e.plan}, budget ${e.budget / PLANS[e.plan].budget}` : 'no plan')

const prices: Record<string, string> = {}
for (const [plan, usd] of [['light', 5], ['pro', 20]] as const) {
  const product = await stripe('POST', 'products', { name: `plan-ledger sandbox ${plan}` })
  prices[plan] = (await stripe('POST', 'prices', {
    product: product.id, currency: 'usd', unit_amount: usd * 100, 'recurring[interval]': 'month', 'metadata[plan]': plan,
  })).id
}

const t0 = Math.floor(Date.now() / 1000)
const clock = await stripe('POST', 'test_helpers/test_clocks', { frozen_time: t0 })
try {
  const advance = async (to: number) => {
    await stripe('POST', `test_helpers/test_clocks/${clock.id}/advance`, { frozen_time: to })
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 2000))
      if ((await stripe('GET', `test_helpers/test_clocks/${clock.id}`)).status === 'ready') return
    }
    throw new Error('the test clock did not become ready')
  }
  const customer = await stripe('POST', 'customers', { test_clock: clock.id, name: 'plan-ledger sandbox' })
  const card = await stripe('POST', 'payment_methods/pm_card_visa/attach', { customer: customer.id })
  const created = await stripe('POST', 'subscriptions', {
    customer: customer.id, 'items[0][price]': prices.light!, default_payment_method: card.id, 'metadata[account_id]': 'acc-1',
  })
  const id: string = created.id

  let fetches = 0
  const fetcher = async () => {
    fetches++
    return fromStripe(await stripe('GET', `subscriptions/${id}`))
  }
  const stores = new Stores(openDb(':memory:'), fetcher)
  const item = created.items.data[0]
  check('where Stripe keeps the period', true,
    `${item.current_period_start ? 'on the subscription item' : 'on the subscription'} (API version ${version})`)

  let n = 0
  const notice = (at: number) => stores.notice({ store: 'stripe', eventId: `probe-${n++}`, storeId: id }, at * 1000)

  await notice(t0)
  const first = stores.entitlement('acc-1', t0 * 1000)
  check('a new subscription gives its plan', first.plan === 'light' && first.budget === PLANS.light.budget, show(first))

  await advance(t0 + 10 * DAY)
  await stripe('POST', `subscriptions/${id}`, { 'items[0][id]': item.id, 'items[0][price]': prices.pro!, proration_behavior: 'always_invoice' })
  await notice(t0 + 10 * DAY)
  const up = stores.entitlement('acc-1', (t0 + 10 * DAY) * 1000)
  check('a move up takes effect at once', up.plan === 'pro', show(up))
  check('a move up keeps the period, so what was spent still counts',
    up.plan !== null && first.plan !== null && up.periodStart === first.periodStart,
    up.plan && first.plan ? `period start ${up.periodStart === first.periodStart ? 'unchanged' : 'moved by Stripe'}` : '')

  // Stripe's own events for this subscription, replayed backwards and twice into a fresh copy.
  const events = (await stripe('GET', 'events', { limit: 100 })).data
    .filter((e: any) => String(e.type).startsWith('customer.subscription.') && e.data.object.id === id)
  const replay = new Stores(openDb(':memory:'), fetcher)
  const outcomes: string[] = []
  for (const e of [...events, ...events]) outcomes.push(await replay.notice({ store: 'stripe', eventId: e.id, storeId: id }, (t0 + 10 * DAY) * 1000))
  const again = replay.entitlement('acc-1', (t0 + 10 * DAY) * 1000)
  check('real events, newest first and each sent twice, end in the same plan',
    again.plan === up.plan && outcomes.filter((o) => o === 'duplicate').length === events.length,
    `${events.length} events (${events.map((e: any) => e.type.split('.').pop()).join(', ')}), ${show(again)}`)

  // The card starts to fail, then the renewal comes.
  const bad = await stripe('POST', 'payment_methods/pm_card_chargeCustomerFail/attach', { customer: customer.id })
  await stripe('POST', `subscriptions/${id}`, { default_payment_method: bad.id })
  const renewal: number = (await stripe('GET', `subscriptions/${id}`)).items.data[0].current_period_end
  await advance(renewal + 2 * 3600)
  const late = await stripe('GET', `subscriptions/${id}`)
  await notice(renewal + 2 * 3600)
  const unpaid = stores.entitlement('acc-1', (renewal + 2 * 3600) * 1000)
  check('a failed renewal opens only part of the new budget',
    late.status === 'past_due' && unpaid.plan === 'pro' && unpaid.budget === PLANS.pro.budget * UNPAID_SHARE,
    `Stripe says ${late.status}; ${show(unpaid)}`)
  const after = stores.entitlement('acc-1', (renewal + 4 * DAY) * 1000)
  check('and nothing once the grace is over', after.plan === null, show(after))

  await stripe('DELETE', `subscriptions/${id}`)
  await notice(renewal + 3 * 3600)
  const ended = stores.entitlement('acc-1', (renewal + 3 * 3600) * 1000)
  check('a cancelled subscription gives no plan', ended.plan === null, show(ended))
  console.log(`${fetches} reads of the subscription from Stripe`)
} finally {
  await stripe('DELETE', `test_helpers/test_clocks/${clock.id}`).catch(() => {})
  for (const price of Object.values(prices)) {
    const p = await stripe('POST', `prices/${price}`, { active: 'false' }).catch(() => null)
    if (p) await stripe('POST', `products/${p.product}`, { active: 'false' }).catch(() => {})
  }
}
process.exitCode = results.every((r) => r.ok) ? 0 : 1

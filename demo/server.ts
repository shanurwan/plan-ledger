// plan-ledger set up for the demo page: one site key for http://localhost:5173, and the books served at
// /dev/ledger for the panel beside the chat. Never run this as it is in production: /dev/ledger has no sign-in.
//
//   node server.ts                        answers come from a simulated provider, payment is a stand-in
//   OPENROUTER_API_KEY=… MODEL=… node server.ts     answers come from a real model
//   STRIPE_KEY=sk_test_… node server.ts             payment goes through Stripe's sandbox Checkout
import { randomBytes } from 'node:crypto'
import { openDb } from '../src/db.ts'
import { createGateway } from '../src/gateway.ts'
import { Ledger } from '../src/ledger.ts'
import { Limiter } from '../src/limits.ts'
import { PLANS, type Level, type Plan, type Route } from '../src/plans.ts'
import { Stores, type Subscription } from '../src/stores.ts'
import { stripeClient } from '../src/stripe.ts'
import { createWeb, type Billing } from '../src/web.ts'
import { FakeProvider, PRICE } from '../test/fake.ts'

const PORT = Number(process.env.PORT ?? 8787)
const SITE = process.env.SITE ?? 'http://localhost:5173'
const publicUrl = process.env.PUBLIC_URL ?? `http://localhost:${PORT}`
const { OPENROUTER_API_KEY, STRIPE_KEY, MODEL } = process.env

let route: Route
if (OPENROUTER_API_KEY) {
  if (!MODEL) throw new Error('set MODEL to an OpenRouter model id')
  // Free models cost nothing, so the demo prices them with example figures to have something to meter.
  route = { provider: 'openrouter', kind: 'openai', url: 'https://openrouter.ai/api/v1/chat/completions', key: OPENROUTER_API_KEY, model: MODEL, price: PRICE, onStop: 'cancel' }
} else {
  const fake = new FakeProvider('generated', 25)
  fake.streamsReasoning = true
  fake.answers = { tokens: 400, hidden: 150 }
  route = { provider: 'fake', kind: 'openai', url: await fake.listen(), key: 'k', model: 'simulated', price: PRICE, onStop: 'cancel' }
}
const routes: Record<Level, Route[]> = { quick: [route], smart: [route], expert: [route] }

const db = openDb(process.env.DB ?? ':memory:')
const ledger = new Ledger(db)

// Without a Stripe key the payment page is skipped: the subscription simply starts.
const standIn = new Map<string, Subscription>()
const noPayment: Billing = {
  async start(account, plan, returnTo) {
    const now = Date.now()
    standIn.set(`dev_${account}`, { account, plan, status: 'active', periodStart: now, periodEnd: now + 30 * 86_400_000 })
    return `${returnTo}?dev=dev_${account}`
  },
  async finish(query) {
    return query.get('dev') ?? ''
  },
}
const stripe = STRIPE_KEY ? stripeClient(STRIPE_KEY) : null
const stores = new Stores(db, async (store, id) => {
  const s = standIn.get(id) ?? (await stripe?.fetch(store, id))
  if (!s) throw new Error(`unknown subscription ${id}`)
  return s
})
const web = createWeb({
  db, stores, sites: { pk_demo: SITE }, publicUrl, billing: stripe?.billing ?? noPayment,
  accountSecret: process.env.ACCOUNT_SECRET ?? randomBytes(32).toString('hex'), allowLocal: true,
})

function books(): unknown {
  const b = db.prepare('SELECT account_id, period_start, spent, held, stop_loss FROM budgets ORDER BY period_start DESC LIMIT 1').get() as
    { account_id: string; spent: number; held: number; stop_loss: number } | undefined
  const plan = b && stores.entitlement(b.account_id, Date.now()).plan
  const requests = (db.prepare('SELECT id, state, charged FROM requests ORDER BY created_at DESC LIMIT 8').all() as
    { id: string; state: string; charged: number }[]).map((r) => ({
    ...r,
    attempts: db.prepare(`SELECT model, outcome, usage_source AS usage, input_tokens + output_tokens AS tokens, cost
      FROM attempts WHERE request_id = ? ORDER BY id`).all(r.id),
  }))
  return {
    spent: b?.spent ?? 0, held: b?.held ?? 0, stopLoss: b?.stop_loss ?? 0, budget: plan ? PLANS[plan as Plan].budget : 0,
    cost: (db.prepare('SELECT coalesce(sum(cost), 0) AS n FROM attempts').get() as { n: number }).n, requests,
  }
}

const { server } = createGateway({
  ledger, stores, routes, stripeSecret: 'unused-in-the-demo',
  perAccount: new Limiter(30, 4), perSite: new Limiter(600, 60),
  also: async (req, res, account) => {
    if (req.method === 'GET' && req.url === '/dev/ledger') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(books()))
      return true
    }
    return web(req, res, account)
  },
})
server.listen(PORT, () => console.log(`plan-ledger demo gateway on ${publicUrl} for ${SITE}: ${route.provider} ${route.model}, ${stripe ? 'Stripe sandbox' : 'no payment'}`))

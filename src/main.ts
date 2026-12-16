import { readFileSync } from 'node:fs'
import { openDb } from './db.ts'
import { createGateway } from './gateway.ts'
import { Ledger } from './ledger.ts'
import { Limiter } from './limits.ts'
import type { Level, Route } from './plans.ts'
import { fromStripe, Stores } from './stores.ts'

function env(name: string): string {
  const v = process.env[name]
  if (!v) throw new Error(`${name} is not set`)
  return v
}

// routes.json names the variable that holds each provider key, so the file itself has no secrets.
const file = JSON.parse(readFileSync(env('ROUTES'), 'utf8')) as Record<Level, (Omit<Route, 'key'> & { keyEnv: string })[]>
const load = (level: Level): Route[] => file[level].map(({ keyEnv, ...r }) => ({ ...r, key: env(keyEnv) }))
const routes = { quick: load('quick'), smart: load('smart'), expert: load('expert') }

const db = openDb(env('DB'))
const ledger = new Ledger(db)
console.log(`gave back ${ledger.recover(Date.now())} holds left by the last run`)

const stripeKey = env('STRIPE_KEY')
const stores = new Stores(db, async (store, id) => {
  // Apple and Google events have no endpoint here: their signatures would have to be checked first.
  if (store !== 'stripe') throw new Error(`no ${store} client`)
  const res = await fetch(`https://api.stripe.com/v1/subscriptions/${encodeURIComponent(id)}`, {
    headers: { authorization: `Bearer ${stripeKey}` }, signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) throw new Error(`Stripe answered ${res.status}`)
  return fromStripe(await res.json())
})

const { server, settled } = createGateway({
  ledger, stores, routes, stripeSecret: env('STRIPE_WEBHOOK_SECRET'),
  perAccount: new Limiter(30, 4), perSite: new Limiter(600, 60),
})
server.listen(Number(process.env.PORT ?? 8080))

const late = setInterval(() => {
  void stores.catchUp(Date.now()).then(({ failed }) => {
    for (const f of failed) console.error(`could not re-read ${f.store} ${f.storeId}:`, f.error)
  })
}, 5 * 60_000)

// On a deploy: take no new requests, let the open answers finish and settle, then leave.
process.on('SIGTERM', () => {
  clearInterval(late)
  // Closed connections are not enough: a stopped answer is charged after its connection has gone.
  server.close(async () => {
    await settled()
    db.close()
    process.exit(0)
  })
  server.closeIdleConnections()
})

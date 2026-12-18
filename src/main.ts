import { readFileSync } from 'node:fs'
import { openDb } from './db.ts'
import { createGateway } from './gateway.ts'
import { Ledger } from './ledger.ts'
import { Limiter } from './limits.ts'
import type { Level, Route } from './plans.ts'
import { Stores } from './stores.ts'
import { stripeClient } from './stripe.ts'
import { createWeb } from './web.ts'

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

// Only Stripe has a client. Apple and Google events have no endpoint here: their signatures would have to be checked first.
const stripe = stripeClient(env('STRIPE_KEY'))
const stores = new Stores(db, stripe.fetch)

// SITES is JSON: each public site key and the origin it belongs to, such as {"pk_shop":"https://shop.example"}.
const web = createWeb({
  db, stores, billing: stripe.billing, sites: JSON.parse(process.env.SITES ?? '{}'),
  accountSecret: env('ACCOUNT_SECRET'), allowLocal: process.env.ALLOW_LOCALHOST === '1',
  publicUrl: process.env.PUBLIC_URL ?? `http://localhost:${process.env.PORT ?? 8080}`,
})

const { server, settled } = createGateway({
  ledger, stores, routes, stripeSecret: env('STRIPE_WEBHOOK_SECRET'), also: web,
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

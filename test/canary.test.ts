import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { canary } from '../src/canary.ts'
import { openDb } from '../src/db.ts'
import { createGateway, hash } from '../src/gateway.ts'
import { Ledger } from '../src/ledger.ts'
import { Limiter } from '../src/limits.ts'
import { Stores } from '../src/stores.ts'
import { FakeProvider, routes } from './fake.ts'

test('the canary passes on a healthy gateway and names the part that broke', async (t) => {
  const provider = new FakeProvider('generated', 0)
  const url = await provider.listen()
  const db = openDb(':memory:')
  const now = Date.now()
  const stores = new Stores(db, async () => ({ account: 'canary', plan: 'light', status: 'active', periodStart: now, periodEnd: now + 86_400_000 }))
  await stores.notice({ store: 'stripe', eventId: 'e', storeId: 's' }, now)
  db.prepare('INSERT INTO tokens (hash, account_id, site, expires_at) VALUES (?, ?, ?, ?)').run(hash('tok'), 'canary', 'canary', now + 900_000)
  const ledger = new Ledger(db)
  const { server } = createGateway({ ledger, stores, routes: routes(url), perAccount: new Limiter(99, 9), perSite: new Limiter(99, 9), stripeSecret: 's' })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => {
    server.close()
    server.closeAllConnections()
    provider.close()
  })
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const broken = async () => (await canary(base, 'tok')).filter((c) => !c.ok).map((c) => c.name)

  assert.deepEqual(await broken(), [])
  const settle = ledger.settle.bind(ledger)
  ledger.settle = (id, _charge, loss, at) => settle(id, 0, loss, at)
  assert.deepEqual(await broken(), ['metering'])
  ledger.settle = settle
  provider.close()
  assert.deepEqual(await broken(), ['answer', 'metering'])
  db.exec('DELETE FROM tokens')
  assert.deepEqual(await broken(), ['sign-in', 'answer', 'metering'])
})

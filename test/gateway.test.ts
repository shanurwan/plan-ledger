import assert from 'node:assert/strict'
import { connect, type AddressInfo } from 'node:net'
import { after, test } from 'node:test'
import { openDb, type Db } from '../src/db.ts'
import { createGateway, hash, type Options } from '../src/gateway.ts'
import { Ledger } from '../src/ledger.ts'
import { Limiter } from '../src/limits.ts'
import { PLANS, USD, type Plan } from '../src/plans.ts'
import { Stores, type Subscription } from '../src/stores.ts'
import { chat, FakeProvider, PRICE, routes, signStripe } from './fake.ts'

const closers: (() => void)[] = []
after(() => closers.forEach((c) => c()))

async function setup(o: { plan?: Plan; provider?: FakeProvider; onStop?: 'cancel' | 'drain' } & Partial<Options> = {}) {
  const provider = o.provider ?? new FakeProvider()
  const url = await provider.listen()
  const db = openDb(':memory:')
  const start = Date.now() - 1000
  const sub: Subscription = { account: 'acc', plan: o.plan ?? 'light', status: 'active', periodStart: start, periodEnd: start + 30 * 86_400_000 }
  const stores = new Stores(db, async () => sub)
  await stores.notice({ store: 'stripe', eventId: 'evt_0', storeId: 'sub_1' }, Date.now())
  db.prepare('INSERT INTO tokens (hash, account_id, site, expires_at) VALUES (?, ?, ?, ?)').run(hash('tok'), 'acc', 'https://a.example', Date.now() + 900_000)
  db.prepare('INSERT INTO tokens (hash, account_id, site, expires_at) VALUES (?, ?, ?, ?)').run(hash('old'), 'acc', 'https://a.example', Date.now() - 1)
  const ledger = new Ledger(db)
  const { server, settled: allSettled } = createGateway({
    ledger, stores, routes: routes(url, o.onStop), perAccount: new Limiter(1000, 100), perSite: new Limiter(1000, 100),
    stripeSecret: 'whsec', firstByteMs: 300, ...o,
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  closers.push(() => {
    server.close()
    server.closeAllConnections()
    provider.close()
  })
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, db, ledger, provider, sub, server, allSettled }
}

const one = (db: Db, sql: string) => db.prepare(sql).get() as any
const settled = async (db: Db) => {
  for (let i = 0; i < 200; i++) {
    if (one(db, "SELECT count(*) AS n FROM requests WHERE state = 'open'").n === 0) return
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.fail('a request stayed open')
}
const billed = (p: FakeProvider) => [...p.bill.values()].reduce((a, b) => a + b, 0)

test('a finished answer is charged at the provider price, hidden reasoning included', async () => {
  const { base, db, provider } = await setup()
  const r = await chat(base, 'tok', { tokens: 20, hidden: 50 })
  assert.equal(r.done, true)
  const { charged } = one(db, 'SELECT charged FROM requests')
  assert.equal(charged, billed(provider))
  assert.ok(charged >= 70 * PRICE.output)
  assert.deepEqual({ ...one(db, 'SELECT spent, held FROM budgets') }, { spent: charged, held: 0 })
})

test('an answer that is only reasoning is still charged', async () => {
  const { base, db, provider } = await setup()
  assert.equal((await chat(base, 'tok', { tokens: 0, hidden: 500 })).done, true)
  assert.equal(one(db, 'SELECT charged FROM requests').charged, billed(provider))
})

test('Stop charges for what was received and leaves no hold', async () => {
  const { base, db } = await setup({ provider: new FakeProvider('generated', 5) })
  await chat(base, 'tok', { tokens: 400 }, { stopAfter: 10 })
  await settled(db)
  const a = one(db, 'SELECT * FROM attempts')
  assert.equal(a.outcome, 'stopped')
  assert.equal(a.usage_source, 'estimated')
  assert.ok(a.output_tokens > 5 && a.output_tokens < 60, `${a.output_tokens} tokens`)
  assert.equal(one(db, 'SELECT charged FROM requests').charged, a.cost)
  assert.equal(one(db, 'SELECT held FROM budgets').held, 0)
})

test('Stop counts streamed reasoning, so a stop that shows little text is not nearly free', async () => {
  const provider = new FakeProvider('generated', 1)
  provider.streamsReasoning = true
  const { base, db } = await setup({ provider })
  const r = await chat(base, 'tok', { tokens: 200, hidden: 300 }, { stopAfter: 3 })
  await settled(db)
  await new Promise((ok) => setTimeout(ok, 30))
  const { charged } = one(db, 'SELECT charged FROM requests')
  assert.ok(r.text.length < 40)
  assert.ok(charged > 0.7 * billed(provider) && charged < 1.6 * billed(provider), `${charged} for a bill of ${billed(provider)}`)
})

test('Stop with "drain" reads to the end, so the cost is the provider\'s own count', async () => {
  const { base, db, provider } = await setup({ onStop: 'drain', provider: new FakeProvider('generated', 3) })
  await chat(base, 'tok', { tokens: 150, hidden: 100 }, { stopAfter: 5 })
  await settled(db)
  const a = one(db, 'SELECT * FROM attempts')
  assert.equal(a.outcome, 'stopped')
  assert.equal(a.usage_source, 'reported')
  assert.equal(a.cost, billed(provider))
  const { charged } = one(db, 'SELECT charged FROM requests')
  assert.ok(charged > 0 && charged < a.cost / 2, 'the user pays for what arrived, not for the whole answer')
  assert.equal(one(db, 'SELECT stop_loss FROM budgets').stop_loss, a.cost - charged)
})

test('Stop before the first word still pays for the question', async () => {
  const { base, db } = await setup()
  const abort = new AbortController()
  setTimeout(() => abort.abort(), 100)
  const content = JSON.stringify({ tokens: 5, fault: 'silent', pad: 'x'.repeat(100_000) })
  await assert.rejects(fetch(`${base}/v1/chat/completions`, {
    method: 'POST', signal: abort.signal, headers: { authorization: 'Bearer tok' },
    body: JSON.stringify({ model: 'quick', stream: true, messages: [{ role: 'user', content }] }),
  }))
  await settled(db)
  assert.equal(one(db, 'SELECT charged FROM requests').charged, Math.ceil(content.length / 4) * PRICE.input)
})

test('stopping late again and again runs into the budget once the bill is known', async () => {
  const { base, db, ledger, provider } = await setup({ provider: new FakeProvider('full') })
  await chat(base, 'tok', { tokens: 30, hidden: 3000 }, { stopAfter: 29 })
  await settled(db)
  await new Promise((r) => setTimeout(r, 50))
  const first = ledger.reconcile('fake', provider.lines())
  assert.deepEqual(ledger.reconcile('fake', provider.lines()), first)
  const loss = one(db, 'SELECT stop_loss FROM budgets').stop_loss
  assert.equal(loss, billed(provider) - one(db, 'SELECT charged FROM requests').charged)
  db.prepare('UPDATE budgets SET stop_loss = ?').run(Math.round(PLANS.light.budget * 1.1))
  assert.equal((await chat(base, 'tok', { tokens: 5 })).code, 'plan_budget_spent')
})

test('after a crash the hold and the try are given back', async () => {
  const { base, db, ledger, sub } = await setup()
  const script = { tokens: 5 }
  const body = JSON.stringify({ model: 'quick', stream: true, messages: [{ role: 'user', content: JSON.stringify(script) }] })
  for (let i = 0; i < 4; i++) {
    const r = ledger.reserve({ account: 'acc', key: 'k', bodyHash: hash(body), period: sub.periodStart, limit: USD, stopAllowance: 0, now: Date.now() }, () => 500)
    assert.equal(r.ok, true)
    assert.equal(ledger.recover(Date.now()), 1)
  }
  assert.equal(one(db, 'SELECT held FROM budgets').held, 0)
  assert.equal((await chat(base, 'tok', script, { key: 'k' })).done, true)
})

test('a shutdown can wait for stopped answers to be charged', async () => {
  const { base, db, server, allSettled } = await setup({ onStop: 'drain', provider: new FakeProvider('generated', 5) })
  await chat(base, 'tok', { tokens: 60 }, { stopAfter: 3 })
  await new Promise((r) => server.close(r))
  assert.equal(one(db, 'SELECT state FROM requests').state, 'open')
  await allSettled()
  assert.equal(one(db, 'SELECT state FROM requests').state, 'settled')
})

test('a reader that stops reading is let go', async () => {
  const { db, server } = await setup({ stalledMs: 100, maxAnswer: 400_000, plan: 'max', provider: new FakeProvider('generated', 0) })
  const body = JSON.stringify({ model: 'quick', stream: true, messages: [{ role: 'user', content: JSON.stringify({ tokens: 390_000 }) }] })
  const socket = connect((server.address() as AddressInfo).port, '127.0.0.1')
  socket.on('error', () => {})
  socket.pause()
  socket.write(`POST /v1/chat/completions HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer tok\r\nContent-Length: ${body.length}\r\n\r\n${body}`)
  while (one(db, 'SELECT count(*) AS n FROM requests').n === 0) await new Promise((r) => setTimeout(r, 10))
  for (let i = 0; i < 1000 && one(db, 'SELECT state FROM requests').state === 'open'; i++) await new Promise((r) => setTimeout(r, 10))
  socket.destroy()
  assert.equal(one(db, 'SELECT outcome FROM attempts').outcome, 'stopped')
})

test('a question the provider rejects is not sent to every route', async () => {
  const { base, db, provider } = await setup()
  assert.equal((await chat(base, 'tok', { tokens: 5, fault: 'reject' })).code, 'question_rejected')
  assert.equal(provider.calls, 1)
  assert.deepEqual({ ...one(db, 'SELECT spent, held FROM budgets') }, { spent: 0, held: 0 })
})

test('a provider that cannot be reached costs nothing', async () => {
  const gone = new FakeProvider()
  const dead = routes(await gone.listen())
  gone.close()
  const { base, db } = await setup({ routes: dead })
  assert.equal((await chat(base, 'tok', { tokens: 5 })).code, 'plan_service_unavailable')
  assert.equal(one(db, 'SELECT sum(cost) AS n FROM attempts').n, 0)
})

test('a retry after a lost reply costs us twice and the user once', async () => {
  const { base, db, provider } = await setup()
  const script = { tokens: 20 }
  assert.equal((await chat(base, 'tok', script, { key: 'k1', dropAtEnd: true })).done, false)
  await settled(db)
  assert.equal((await chat(base, 'tok', script, { key: 'k1' })).done, true)
  assert.equal(provider.calls, 2)
  assert.equal(one(db, 'SELECT count(*) AS n FROM requests').n, 1)
  assert.equal(one(db, 'SELECT spent FROM budgets').spent, billed(provider) / 2)
  assert.equal(one(db, 'SELECT sum(cost) AS n FROM attempts').n, billed(provider))
})

test('a key cannot be reused for another question, or without end', async () => {
  const { base } = await setup()
  await chat(base, 'tok', { tokens: 2 }, { key: 'k' })
  assert.equal((await chat(base, 'tok', { tokens: 3 }, { key: 'k' })).code, 'key_body_mismatch')
  await chat(base, 'tok', { tokens: 2 }, { key: 'k' })
  await chat(base, 'tok', { tokens: 2 }, { key: 'k' })
  assert.equal((await chat(base, 'tok', { tokens: 2 }, { key: 'k' })).code, 'key_spent')
})

test('the same key twice at once runs once', async () => {
  const { base, provider } = await setup()
  const rs = await Promise.all([1, 2].map(() => chat(base, 'tok', { tokens: 50 }, { key: 'k' })))
  assert.deepEqual(rs.map((r) => r.status).sort(), [200, 409])
  assert.equal(provider.calls, 1)
})

test('a refused call falls over to the next route and only the answer is charged', async () => {
  const { base, db, provider } = await setup()
  assert.equal((await chat(base, 'tok', { tokens: 10, fault: 'refuse' })).done, true)
  const rows = db.prepare('SELECT model, outcome, cost FROM attempts ORDER BY id').all().map((r) => ({ ...r }))
  assert.deepEqual(rows, [{ model: 'a', outcome: 'refused', cost: 0 }, { model: 'b', outcome: 'completed', cost: billed(provider) }])
})

test('a provider that never answers times out; its possible cost is recorded, not charged', async () => {
  const { base, db, provider } = await setup()
  assert.equal((await chat(base, 'tok', { tokens: 10, fault: 'silent' })).done, true)
  const first = one(db, 'SELECT * FROM attempts ORDER BY id LIMIT 1')
  assert.equal(first.outcome, 'no_reply')
  assert.ok(first.cost > 0)
  assert.equal(one(db, 'SELECT charged FROM requests').charged, billed(provider))
})

test('an answer cut half way is not restarted on another model', async () => {
  const { base, db, provider } = await setup()
  const r = await chat(base, 'tok', { tokens: 20, fault: 'cut' })
  assert.equal(r.code, 'answer_cut')
  assert.ok(r.text.length > 0)
  assert.equal(provider.calls, 1)
  assert.equal(one(db, 'SELECT outcome FROM attempts').outcome, 'cut')
})

test('parallel requests cannot overspend the last of a budget', async () => {
  const { base, db } = await setup()
  const left = 1_000 * PRICE.output
  db.prepare('INSERT INTO budgets VALUES (?, (SELECT period_start FROM subscriptions), ?, 0, 0)').run('acc', PLANS.light.budget - left)
  const rs = await Promise.all(Array.from({ length: 30 }, () => chat(base, 'tok', { tokens: 400 }, { max: 400 })))
  assert.ok(rs.some((r) => r.status === 200))
  assert.ok(rs.some((r) => r.code === 'plan_budget_spent'))
  assert.ok(one(db, 'SELECT spent FROM budgets').spent <= PLANS.light.budget)
})

test('near the end of a budget the answer is shortened, not refused', async () => {
  const { base, db, provider } = await setup()
  db.prepare('INSERT INTO budgets VALUES (?, (SELECT period_start FROM subscriptions), ?, 0, 0)').run('acc', PLANS.light.budget - 400 * PRICE.output)
  const r = await chat(base, 'tok', { tokens: 1000 })
  assert.equal(r.status, 200)
  assert.equal(r.finish, 'length')
  assert.ok(billed(provider) <= 400 * PRICE.output, 'the provider was told the shorter limit')
  assert.ok(one(db, 'SELECT spent FROM budgets').spent <= PLANS.light.budget)
})

test('a move up takes effect at once and keeps what was spent', async () => {
  const { base, db, sub } = await setup()
  db.prepare('INSERT INTO budgets VALUES (?, ?, ?, 0, 0)').run('acc', sub.periodStart, PLANS.light.budget)
  assert.equal((await chat(base, 'tok', { tokens: 5 })).code, 'plan_budget_spent')
  sub.plan = 'pro'
  const raw = JSON.stringify({ id: 'evt_up', type: 'customer.subscription.updated', data: { object: { id: 'sub_1' } } })
  const hook = await fetch(`${base}/webhooks/stripe`, { method: 'POST', body: raw, headers: { 'stripe-signature': signStripe(raw, 'whsec') } })
  assert.equal(hook.status, 200)
  assert.equal((await chat(base, 'tok', { tokens: 5 }, { model: 'smart' })).done, true)
  assert.ok(one(db, 'SELECT spent FROM budgets').spent > 3 * USD)
})

test('refusals: token, plan level, body, webhook signature', async () => {
  const { base, db } = await setup()
  assert.equal((await chat(base, 'nope', { tokens: 1 })).status, 401)
  assert.equal((await chat(base, 'old', { tokens: 1 })).status, 401)
  assert.equal((await chat(base, 'tok', { tokens: 1 }, { model: 'expert' })).code, 'plan_level_not_included')
  assert.equal((await chat(base, 'tok', { tokens: 1 }, { model: 'gpt' })).code, 'unknown_level')
  const forged = await fetch(`${base}/webhooks/stripe`, { method: 'POST', body: '{}', headers: { 'stripe-signature': signStripe('{}', 'wrong') } })
  assert.equal(forged.status, 400)
  assert.equal(one(db, 'SELECT count(*) AS n FROM requests').n, 0)
})

test('limits answer 429 with Retry-After and follow the account, not the address', async () => {
  const { base, db } = await setup({ perAccount: new Limiter(2, 5) })
  db.prepare('INSERT INTO subscriptions SELECT store, ?, ?, plan, status, period_start, period_end, NULL, NULL, 0 FROM subscriptions').run('sub_2', 'acc2')
  db.prepare('INSERT INTO tokens (hash, account_id, site, expires_at) VALUES (?, ?, ?, ?)').run(hash('tok2'), 'acc2', 'https://a.example', Date.now() + 900_000)
  await chat(base, 'tok', { tokens: 1 })
  await chat(base, 'tok', { tokens: 1 })
  const r = await chat(base, 'tok', { tokens: 1 })
  assert.equal(r.code, 'plan_rate_limited')
  assert.ok(Number(r.retryAfter) >= 1)
  assert.equal((await chat(base, 'tok2', { tokens: 1 })).status, 200)
})

test('reconcile finds what a stopped answer really cost', async () => {
  const { base, db, ledger, provider } = await setup({ provider: new FakeProvider('full', 2) })
  await chat(base, 'tok', { tokens: 20 })
  await chat(base, 'tok', { tokens: 300, hidden: 100 }, { stopAfter: 10 })
  await settled(db)
  await new Promise((r) => setTimeout(r, 50))
  const r = ledger.reconcile('fake', provider.lines())
  assert.equal(r.matched, 1)
  assert.equal(r.differed, 1)
  assert.deepEqual(r.untraced, [])
  assert.ok(r.under > 100 * PRICE.output)
  assert.equal(r.over, 0)
})

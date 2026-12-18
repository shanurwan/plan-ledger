import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { openDb } from '../src/db.ts'
import { createGateway } from '../src/gateway.ts'
import { Ledger } from '../src/ledger.ts'
import { Limiter } from '../src/limits.ts'
import type { Plan } from '../src/plans.ts'
import { Stores, type Subscription } from '../src/stores.ts'
import { createWeb, TOKEN_MS } from '../src/web.ts'
import { FakeProvider, routes } from './fake.ts'

const SITE = 'https://shop.example'
const BACK = `${SITE}/callback`

async function setup(t: { after: (fn: () => void) => void }, o: { allowLocal?: boolean } = {}) {
  const provider = new FakeProvider('generated', 0)
  const url = await provider.listen()
  const db = openDb(':memory:')
  let clock = Date.now()
  const now = () => clock
  // A stand-in for the payment page: it "pays" at once and hands back a subscription id.
  const paid = new Map<string, Subscription>()
  const stores = new Stores(db, async (_store, id) => paid.get(id)!)
  const billing = {
    start: async (account: string, plan: Plan, returnTo: string) => {
      starts.n++
      if (starts.fail) throw new Error('the store is down')
      paid.set(`sub_${account}`, { account, plan, status: 'active', periodStart: clock, periodEnd: clock + 30 * 86_400_000 })
      return `${returnTo}?session=sub_${account}`
    },
    finish: async (q: URLSearchParams) => q.get('session')!,
  }
  const starts = { n: 0, fail: false }
  const web = createWeb({ db, stores, billing, sites: { pk_shop: SITE }, publicUrl: 'http://gateway.test', now, accountSecret: 'test-secret', allowLocal: o.allowLocal ?? true })
  const { server } = createGateway({
    ledger: new Ledger(db), stores, routes: routes(url), also: web, now,
    perAccount: new Limiter(999, 99), perSite: new Limiter(999, 99), stripeSecret: 's',
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  t.after(() => {
    server.close()
    server.closeAllConnections()
    provider.close()
  })
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const form = (path: string, fields: Record<string, string>) =>
    fetch(base + path, { method: 'POST', body: new URLSearchParams(fields), redirect: 'manual' })

  /** Signs in as the SDK does and returns the code the site would get back. */
  async function authorize(o: { email?: string; redirect?: string; key?: string; go?: string } = {}) {
    const verifier = randomBytes(32).toString('base64url')
    const ask = {
      response_type: 'code', client_id: o.key ?? 'pk_shop', redirect_uri: o.redirect ?? BACK, state: 'st4te',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    }
    const shown = await fetch(`${base}/signin?${new URLSearchParams(ask)}`)
    const res = shown.ok ? await form('/signin', { ...ask, email: o.email ?? 'reader@example.com', go: o.go ?? 'authorize' }) : shown
    const back = res.headers.get('location') ? new URL(res.headers.get('location')!) : null
    return { status: res.status, page: shown.ok ? await shown.text() : '', back, verifier, code: back?.searchParams.get('code') ?? '' }
  }
  const exchange = (code: string, verifier: string, redirect = BACK) =>
    form('/oauth/token', { client_id: 'pk_shop', grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirect })
  const refresh = (token: string) => form('/oauth/token', { client_id: 'pk_shop', grant_type: 'refresh_token', refresh_token: token })
  async function signedIn(email?: string) {
    const a = await authorize(email ? { email } : {})
    return (await (await exchange(a.code, a.verifier)).json()) as { access_token: string; refresh_token: string; expires_in: number }
  }
  const call = (path: string, token: string, init: RequestInit = {}, origin = SITE) =>
    fetch(base + path, { ...init, headers: { authorization: `Bearer ${token}`, origin, 'content-type': 'application/json' } })
  const ask = (token: string, origin = SITE, content: unknown = 'hello') =>
    call('/v1/chat/completions', token, { method: 'POST', body: JSON.stringify({ model: 'quick', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content }] }) }, origin)
  const code = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code
  return { starts, stores, base, db, authorize, exchange, refresh, signedIn, call, ask, code, form, pass: (ms: number) => (clock += ms) }
}

test('a site signs a visitor in and the token answers a question', async (t) => {
  const s = await setup(t)
  const a = await s.authorize()
  assert.match(a.page, /https:\/\/shop\.example<\/b> wants to use your plan/)
  assert.equal(a.status, 303)
  assert.equal(a.back!.origin + a.back!.pathname, BACK)
  assert.equal(a.back!.searchParams.get('state'), 'st4te')
  const tokens = (await (await s.exchange(a.code, a.verifier)).json()) as any
  assert.equal(tokens.expires_in, 900)

  // No plan yet: the chat is refused with the code the SDK shows the plans for.
  assert.equal(await s.code(await s.ask(tokens.access_token)), 'plan_inactive')
  const before = (await (await s.call('/_plan/web/subscription', tokens.access_token)).json()) as any
  assert.equal(before.status, 'none')
  assert.deepEqual(before.plans.map((p: any) => [p.id, p.price.amount, p.levels.length]), [['light', 500, 1], ['pro', 2000, 2], ['max', 5000, 3]])

  const { url } = (await (await s.call('/_plan/web/billing-page', tokens.access_token, { method: 'POST', body: '{"plan":"pro"}' })).json()) as any
  const pay = await fetch(url.replace('http://gateway.test', s.base), { redirect: 'manual' })
  const done = await fetch(pay.headers.get('location')!.replace('http://gateway.test', s.base))
  assert.match(await done.text(), /You are subscribed/)
  assert.equal((await fetch(url.replace('http://gateway.test', s.base), { redirect: 'manual' })).status, 400, 'a billing link works once')

  const after = (await (await s.call('/_plan/web/subscription', tokens.access_token)).json()) as any
  assert.deepEqual([after.status, after.plan, after.levels], ['active', 'pro', ['quick', 'smart']])
  const answer = await s.ask(tokens.access_token, SITE, [{ type: 'text', text: 'hello' }])
  assert.equal(answer.status, 200)
  assert.match(await answer.text(), /"finish_reason":"stop".*\n\ndata: \[DONE\]/s)
  assert.equal(await s.code(await s.call('/_plan/web/billing-page', tokens.access_token, { method: 'POST', body: '{"plan":"max"}' })), 'already_subscribed')
})

test('a code needs its verifier, its redirect address, and works once', async (t) => {
  const s = await setup(t)
  const wrongVerifier = await s.authorize()
  assert.equal((await s.exchange(wrongVerifier.code, 'x'.repeat(43))).status, 400)
  const wrongRedirect = await s.authorize()
  assert.equal((await s.exchange(wrongRedirect.code, wrongRedirect.verifier, `${SITE}/other`)).status, 400)
  const once = await s.authorize()
  assert.equal((await s.exchange(once.code, once.verifier)).status, 200)
  const again = await s.exchange(once.code, once.verifier)
  assert.deepEqual([again.status, ((await again.json()) as any).error], [400, 'invalid_grant'])
  const late = await s.authorize()
  s.pass(61_000)
  assert.equal((await s.exchange(late.code, late.verifier)).status, 400)
})

test('the sign-in only goes back to the site of the key, or to localhost', async (t) => {
  const s = await setup(t)
  assert.equal((await s.authorize({ redirect: 'https://evil.example/callback' })).status, 400)
  assert.equal((await s.authorize({ redirect: 'https://shop.example.evil.example/callback' })).status, 400)
  assert.equal((await s.authorize({ key: 'pk_unknown' })).status, 400)
  const local = await s.authorize({ redirect: 'http://localhost:5173/callback.html' })
  assert.equal(local.back!.origin, 'http://localhost:5173')
  const cancelled = await s.authorize({ go: 'cancel' })
  assert.deepEqual([cancelled.back!.searchParams.get('error'), cancelled.code], ['access_denied', ''])
})

test('a token works only from its site, and for 15 minutes', async (t) => {
  const s = await setup(t)
  const { access_token: token } = await s.signedIn()
  assert.equal(await s.code(await s.ask(token, 'https://other.example')), 'plan_token_invalid')
  assert.equal(await s.code(await s.ask(token)), 'plan_inactive')
  s.pass(TOKEN_MS)
  assert.equal(await s.code(await s.ask(token)), 'plan_token_invalid')
})

test('a refresh token works once, and a second use ends the sign-in', async (t) => {
  const s = await setup(t)
  const first = await s.signedIn()
  const second = (await (await s.refresh(first.refresh_token)).json()) as any
  assert.equal(await s.code(await s.ask(second.access_token)), 'plan_inactive')
  const other = await s.signedIn()
  assert.equal((await s.refresh(first.refresh_token)).status, 400)
  assert.equal((await s.refresh(second.refresh_token)).status, 400, 'the newer token of the same sign-in is ended too')
  assert.equal(await s.code(await s.ask(second.access_token)), 'plan_token_invalid', 'and so is the access token it made')
  assert.equal(await s.code(await s.ask(other.access_token)), 'plan_inactive', 'another sign-in of the same person is not')
  assert.equal((await s.refresh(other.refresh_token)).status, 200)
  const both = await Promise.all(Array.from({ length: 20 }, () => s.refresh(other.refresh_token)))
  assert.equal(both.filter((r) => r.status === 200).length, 0)
})

test('signing out revokes the sign-in at once', async (t) => {
  const s = await setup(t)
  const tokens = await s.signedIn()
  assert.equal((await s.form('/oauth/revoke', { client_id: 'pk_shop', token: tokens.refresh_token })).status, 200)
  assert.equal((await s.refresh(tokens.refresh_token)).status, 400)
  assert.equal(await s.code(await s.ask(tokens.access_token)), 'plan_token_invalid')
})

test('signing out on one device leaves the other signed in', async (t) => {
  const s = await setup(t)
  const phone = await s.signedIn()
  const laptop = await s.signedIn()
  await s.form('/oauth/revoke', { client_id: 'pk_shop', token: phone.refresh_token })
  assert.equal(await s.code(await s.ask(laptop.access_token)), 'plan_inactive')
})

test('the sign-in form takes nothing from the link but the request itself', async (t) => {
  const s = await setup(t)
  const verifier = 'v'.repeat(43)
  const ask = new URLSearchParams({
    response_type: 'code', client_id: 'pk_shop', redirect_uri: BACK, state: 's', code_challenge_method: 'S256',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  })
  const page = await (await fetch(`${s.base}/signin?${ask}&email=attacker%40evil.example&go=authorize&x=%22%3E%3Cscript%3E`)).text()
  assert.ok(!page.includes('attacker') && !page.includes('<script') && !/type="hidden" name="(go|email|x)"/.test(page))
  assert.equal([...page.matchAll(/type="hidden"/g)].length, 6)
})

test('a redirect that only names localhost is refused, and so is localhost unless it is allowed', async (t) => {
  const s = await setup(t)
  for (const redirect of ['evilapp://localhost/cb', 'javascript://localhost/%0aalert(1)', 'intent://localhost/#Intent;scheme=x;end',
    'https://localhost/cb', 'http://localhost.evil.example/cb', 'http://evil.example@localhost.evil.example/', `${SITE}:8443/callback`, `http://shop.example/callback`]) {
    const ask = { response_type: 'code', client_id: 'pk_shop', redirect_uri: redirect, state: 's', code_challenge: 'c'.repeat(43), code_challenge_method: 'S256' }
    assert.equal((await fetch(`${s.base}/signin?${new URLSearchParams(ask)}`)).status, 400, redirect)
    // The form's own address is checked again when it is posted, with or without the page.
    const posted = await s.form('/signin', { ...ask, email: 'a@b.co', go: 'cancel' })
    assert.deepEqual([posted.status, posted.headers.get('location')], [400, null], redirect)
  }
  assert.equal((await s.authorize({ redirect: `http://localhost:5173/${'x'.repeat(2100)}` })).status, 400)
  const strict = await setup(t, { allowLocal: false })
  assert.equal((await strict.authorize({ redirect: 'http://localhost:5173/callback.html' })).status, 400)
  assert.equal((await strict.authorize()).status, 303)
})

test('a refresh token is refused under another site key, and a token with no site is not a pass', async (t) => {
  const s = await setup(t)
  const tokens = await s.signedIn()
  const other = await s.form('/oauth/token', { client_id: 'pk_other', grant_type: 'refresh_token', refresh_token: tokens.refresh_token })
  assert.equal(other.status, 400)
  // What a browser sends from a page without an origin of its own.
  assert.equal(await s.code(await s.ask(tokens.access_token, 'null')), 'plan_token_invalid')
})

test('the return from the payment page can be opened by anyone, any number of times, and changes nothing', async (t) => {
  const s = await setup(t)
  const buyer = await s.signedIn('buyer@example.com')
  const ticket = async () => ((await (await s.call('/_plan/web/billing-page', buyer.access_token, { method: 'POST', body: '{"plan":"light"}' })).json()) as any).url.replace('http://gateway.test', s.base)
  const [first, second] = [await ticket(), await ticket()]

  s.starts.fail = true
  assert.equal((await fetch(first, { redirect: 'manual' })).status, 500)
  s.starts.fail = false
  const pay = await fetch(first, { redirect: 'manual' })
  assert.equal(pay.status, 303, 'a store error did not use the ticket up')
  const done = pay.headers.get('location')!.replace('http://gateway.test', s.base)
  for (let i = 0; i < 5; i++) assert.equal((await fetch(done)).status, 200)
  assert.equal((s.db.prepare('SELECT count(*) AS n FROM store_events').get() as { n: number }).n, 1)

  assert.equal((await fetch(second, { redirect: 'manual' })).status, 409, 'a second ticket cannot be paid once the first was')
  assert.equal(s.starts.n, 2)
  // Someone else opening the buyer's return page gets no plan from it.
  const stranger = await s.signedIn('stranger@example.com')
  await fetch(done)
  assert.equal(((await (await s.call('/_plan/web/subscription', stranger.access_token)).json()) as any).status, 'none')
})

test('malformed addresses get a 400, and waiting sign-ins cannot pile up without end', async (t) => {
  const s = await setup(t)
  const { connect } = await import('node:net')
  const raw = (target: string) => new Promise<string>((resolve) => {
    const socket = connect(Number(new URL(s.base).port), '127.0.0.1', () => socket.write(`GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`))
    let seen = ''
    socket.on('data', (d) => (seen += d))
    socket.on('close', () => resolve(seen.split('\r\n')[0]!))
  })
  assert.match(await raw('//'), / 400 /)
  assert.match(await raw('http://['), / 400 /)
  const ask = { response_type: 'code', client_id: 'pk_shop', redirect_uri: BACK, state: 's', code_challenge: 'c'.repeat(43), code_challenge_method: 'S256', email: 'a@b.co', go: 'authorize' }
  let busy = 0
  for (let i = 0; i < 10_050; i += 50) {
    const batch = await Promise.all(Array.from({ length: 50 }, () => s.form('/signin', ask)))
    busy += batch.filter((r) => r.status === 503).length
  }
  assert.equal(busy, 50)
  s.pass(61_000)
  assert.equal((await s.form('/signin', ask)).status, 303, 'old ones are dropped, so sign-in works again')
})

test('the same address is the same account, and only a keyed hash of it is stored', async (t) => {
  const s = await setup(t)
  await s.signedIn('Reader@Example.com ')
  await s.signedIn('reader@example.com')
  assert.equal((s.db.prepare('SELECT count(DISTINCT account_id) AS n FROM tokens').get() as { n: number }).n, 1)
  const dump = JSON.stringify(['tokens', 'refresh_tokens'].map((table) => s.db.prepare(`SELECT * FROM ${table}`).all()))
  assert.ok(!dump.toLowerCase().includes('reader'))
  const unkeyed = createHash('sha256').update('reader@example.com').digest('hex')
  assert.ok(!dump.includes(unkeyed.slice(0, 24)), 'the account id cannot be guessed from the address alone')
})

test('a browser on another origin can call, and unsupported requests are refused plainly', async (t) => {
  const s = await setup(t)
  const pre = await fetch(`${s.base}/v1/chat/completions`, {
    method: 'OPTIONS', headers: { origin: SITE, 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,content-type,x-tensorpass-dev-id' },
  })
  assert.deepEqual([pre.status, pre.headers.get('access-control-allow-origin'), pre.headers.get('access-control-allow-headers')],
    [204, '*', 'authorization,content-type,x-tensorpass-dev-id'])
  const { access_token: token } = await s.signedIn()
  const refusal = await s.ask(token)
  assert.equal(refusal.headers.get('access-control-allow-origin'), '*')
  const image = await s.ask(token, SITE, [{ type: 'image_url', image_url: { url: 'data:,' } }])
  assert.equal(await s.code(image), 'bad_messages')
  const tools = await s.call('/v1/chat/completions', token, { method: 'POST', body: JSON.stringify({ model: 'quick', stream: true, tools: [], messages: [{ role: 'user', content: 'x' }] }) })
  assert.equal(await s.code(tools), 'tools_not_supported')
  const free = await fetch(`${s.base}/_plan/free/challenge`, { method: 'POST', body: '{}' })
  assert.deepEqual([free.status, await s.code(free)], [403, 'plan_free_refused'])
})

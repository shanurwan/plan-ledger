// The plan for a visitor of a website, in the protocol the AI Connect SDK speaks to a plan gateway:
// a sign-in page a site opens with its public key and a PKCE challenge, a token endpoint that trades the code
// for a 15 minute token bound to the site's origin and a refresh token that works once, the plans, and a
// billing page. Point the SDK at it with `new AiConnect({ siteKey, planGateway })`.
import { createHash, createHmac, randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Db } from './db.ts'
import { tx } from './db.ts'
import { HttpError, readBody } from './http.ts'
import { isPlan, PLANS, type Plan } from './plans.ts'
import type { Stores } from './stores.ts'

export const TOKEN_MS = 15 * 60_000
export const SIGN_IN_IDLE_MS = 30 * 86_400_000
const CODE_MS = 60_000
const TICKET_MS = 5 * 60_000
const MAX_PENDING = 10_000
const MAX_REDIRECT = 2_000

/** Where the money is taken. `start` returns the page to pay on; `finish` returns the store's subscription id. */
export type Billing = {
  start(account: string, plan: Plan, returnTo: string): Promise<string>
  finish(query: URLSearchParams): Promise<string>
}

export type WebOptions = {
  db: Db
  stores: Stores
  /** Public site keys and the origin each one belongs to. */
  sites: Record<string, string>
  /** This server's own address, as a browser reaches it. */
  publicUrl: string
  billing: Billing
  /** Keys the hash that turns an email address into an account id. */
  accountSecret: string
  /** Lets a sign-in go back to http://localhost, for a developer's own machine. Off unless set. */
  allowLocal?: boolean
  /** Prices shown on the plans card, in cents. They have to match the prices set at the store. */
  prices?: Record<Plan, number>
  now?: () => number
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const secret = () => randomBytes(32).toString('base64url')
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
const LOCAL = ['localhost', '127.0.0.1', '[::1]']
// What a sign-in request is made of. Nothing else from the address reaches the form.
const ASKED = ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state']

type Code = { account: string; siteKey: string; redirectUri: string; challenge: string; expiresAt: number }
type Ticket = { account: string; plan: Plan; expiresAt: number }
type Ask = { siteKey: string; origin: string; redirectUri: string; challenge: string; state: string }

/** Keeps short-lived, use-once values. Old ones are dropped on every insert, and the size has a ceiling. */
function pending<T extends { expiresAt: number }>(now: () => number) {
  const map = new Map<string, T>()
  return {
    put(key: string, value: T): void {
      for (const [k, v] of map) if (v.expiresAt <= now()) map.delete(k)
      if (map.size >= MAX_PENDING) throw new HttpError(503, 'busy', 5)
      map.set(key, value)
    },
    read(key: string): T | undefined {
      const v = map.get(key)
      return v && v.expiresAt > now() ? v : undefined
    },
    drop: (key: string) => void map.delete(key),
  }
}

export function createWeb(o: WebOptions) {
  const now = o.now ?? Date.now
  const { db } = o
  const codes = pending<Code>(now)
  const tickets = pending<Ticket>(now)
  const prices = o.prices ?? { light: 500, pro: 2000, max: 5000 }

  function ask(p: URLSearchParams): Ask {
    const siteKey = p.get('client_id') ?? ''
    const origin = o.sites[siteKey]
    if (!origin) throw new HttpError(400, 'unknown_site_key')
    const given = p.get('redirect_uri') ?? ''
    let redirect: URL
    try {
      redirect = new URL(given)
    } catch {
      throw new HttpError(400, 'bad_redirect_uri')
    }
    // The answer goes back to the site the key belongs to. With allowLocal it may also go to a page served
    // over http from the developer's own machine, and to nothing else that merely names localhost.
    const local = o.allowLocal === true && redirect.protocol === 'http:' && LOCAL.includes(redirect.hostname)
    if (given.length > MAX_REDIRECT || (redirect.origin !== origin && !local)) throw new HttpError(400, 'bad_redirect_uri')
    const challenge = p.get('code_challenge') ?? ''
    const state = p.get('state') ?? ''
    if (p.get('response_type') !== 'code' || p.get('code_challenge_method') !== 'S256' || !/^[\w-]{43}$/.test(challenge) || state.length > 500) {
      throw new HttpError(400, 'bad_request')
    }
    return { siteKey, origin: redirect.origin, redirectUri: redirect.toString(), challenge, state }
  }

  function page(res: ServerResponse, body: string, formTo = ''): void {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY',
      'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${formTo}; frame-ancestors 'none'`,
    }).end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>plan-ledger</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:24em;margin:3em auto;padding:0 1em}
input,button{font:inherit;padding:.5em .7em;margin:.3em 0;width:100%;box-sizing:border-box}small{color:#555}</style>${body}`)
  }

  function signInPage(res: ServerResponse, p: URLSearchParams): void {
    const a = ask(p)
    const hidden = ASKED.map((k) => `<input type="hidden" name="${k}" value="${esc(p.get(k) ?? '')}">`).join('')
    page(res, `<h1>Sign in</h1><p><b>${esc(a.origin)}</b> wants to use your plan for its chat.</p>
<form method="post" action="/signin">${hidden}
<input name="email" type="email" required autofocus placeholder="you@example.com" aria-label="Email">
<button name="go" value="authorize">Authorize</button><button name="go" value="cancel" formnovalidate>Cancel</button></form>
<p><small>Development sign-in: the address is not verified and no email is sent.</small></p>`, a.origin)
  }

  async function signIn(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const p = new URLSearchParams(await readBody(req, 10_000))
    const a = ask(p)
    const back = new URL(a.redirectUri)
    back.searchParams.set('state', a.state)
    const email = (p.get('email') ?? '').trim().toLowerCase()
    if (p.get('go') !== 'authorize') back.searchParams.set('error', 'access_denied')
    else if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new HttpError(400, 'bad_email')
    else {
      const code = secret()
      // The address itself is not kept. A keyed hash of it is what makes the same person the same account.
      const account = `acct_${createHmac('sha256', o.accountSecret).update(email).digest('hex').slice(0, 24)}`
      codes.put(sha(code), { account, siteKey: a.siteKey, redirectUri: a.redirectUri, challenge: a.challenge, expiresAt: now() + CODE_MS })
      back.searchParams.set('code', code)
    }
    res.writeHead(303, { location: back.toString(), 'cache-control': 'no-store' }).end()
  }

  function issue(account: string, site: string, siteKey: string, family: string): Record<string, unknown> {
    const access = secret()
    const refresh = secret()
    tx(db, () => {
      db.prepare('DELETE FROM tokens WHERE expires_at <= ?').run(now())
      db.prepare('DELETE FROM refresh_tokens WHERE expires_at <= ?').run(now())
      db.prepare('INSERT INTO tokens (hash, account_id, site, expires_at, family) VALUES (?, ?, ?, ?, ?)')
        .run(sha(access), account, site, now() + TOKEN_MS, family)
      db.prepare('INSERT INTO refresh_tokens (hash, family, account_id, site, site_key, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(sha(refresh), family, account, site, siteKey, now() + SIGN_IN_IDLE_MS)
    })
    return { access_token: access, token_type: 'Bearer', expires_in: TOKEN_MS / 1000, refresh_token: refresh, scope: 'chat' }
  }

  /** Ends one sign-in: its refresh tokens and the access tokens made from them. Other sign-ins stay. */
  function end(family: string): void {
    tx(db, () => {
      db.prepare('DELETE FROM refresh_tokens WHERE family = ?').run(family)
      db.prepare('DELETE FROM tokens WHERE family = ?').run(family)
    })
  }

  const refused = (why: string) => Object.assign(new HttpError(400, 'invalid_grant'), { oauth: why })

  async function token(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const p = new URLSearchParams(await readBody(req, 10_000))
    const siteKey = p.get('client_id') ?? ''
    if (!o.sites[siteKey]) throw refused('unknown site key')
    let reply: Record<string, unknown>
    if (p.get('grant_type') === 'authorization_code') {
      const key = sha(p.get('code') ?? '')
      const code = codes.read(key)
      codes.drop(key) // a code works once, whether or not the rest matches
      const proof = createHash('sha256').update(p.get('code_verifier') ?? '').digest('base64url')
      if (!code || code.siteKey !== siteKey || code.redirectUri !== p.get('redirect_uri') || code.challenge !== proof) {
        throw refused('the code is wrong, used or too old')
      }
      // The token is bound to the origin the sign-in went back to.
      reply = issue(code.account, new URL(code.redirectUri).origin, siteKey, secret())
    } else if (p.get('grant_type') === 'refresh_token') {
      const hash = sha(p.get('refresh_token') ?? '')
      const row = db.prepare('SELECT * FROM refresh_tokens WHERE hash = ?').get(hash) as
        { family: string; account_id: string; site: string; site_key: string; expires_at: number; used_at: number | null } | undefined
      if (!row || row.expires_at <= now() || row.site_key !== siteKey) throw refused('the sign in has ended')
      if (row.used_at !== null) {
        // A refresh token seen twice may have been copied, so that sign-in ends, with every token made from it.
        end(row.family)
        throw refused('the refresh token was already used')
      }
      // No await between the read above and this write, so two renewals at once cannot both pass.
      db.prepare('UPDATE refresh_tokens SET used_at = ? WHERE hash = ?').run(now(), hash)
      reply = issue(row.account_id, row.site, siteKey, row.family)
    } else throw refused('unknown grant type')
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(reply))
  }

  async function revoke(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const p = new URLSearchParams(await readBody(req, 10_000))
    const row = db.prepare('SELECT family FROM refresh_tokens WHERE hash = ?').get(sha(p.get('token') ?? '')) as { family: string } | undefined
    if (row) end(row.family)
    res.writeHead(200).end()
  }

  function subscription(res: ServerResponse, account: string): void {
    const may = o.stores.entitlement(account, now())
    const plans = (Object.keys(PLANS) as Plan[]).map((id) => ({
      id, name: id[0]!.toUpperCase() + id.slice(1), levels: PLANS[id].levels, price: { amount: prices[id], currency: 'usd' },
    }))
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({
      status: may.plan ? 'active' : 'none', plan: may.plan, levels: may.plan ? PLANS[may.plan].levels : [], plans,
    }))
  }

  // A site's token can start a first subscription. It cannot reach an existing one.
  const firstOnly = (account: string) => {
    if (o.stores.entitlement(account, now()).plan) throw new HttpError(409, 'already_subscribed')
  }

  async function billingPage(req: IncomingMessage, res: ServerResponse, account: string): Promise<void> {
    let plan: unknown
    try {
      plan = JSON.parse(await readBody(req, 1_000)).plan
    } catch {
      throw new HttpError(400, 'bad_json')
    }
    if (!isPlan(plan)) throw new HttpError(400, 'unknown_plan')
    firstOnly(account)
    const ticket = secret()
    tickets.put(sha(ticket), { account, plan, expiresAt: now() + TICKET_MS })
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      .end(JSON.stringify({ url: `${o.publicUrl}/billing?ticket=${ticket}` }))
  }

  async function billing(res: ServerResponse, p: URLSearchParams): Promise<void> {
    const key = sha(p.get('ticket') ?? '')
    const t = tickets.read(key)
    if (!t) throw new HttpError(400, 'ticket_used_or_old')
    // Checked again here: an earlier ticket of the same account may have been paid in the meantime.
    firstOnly(t.account)
    const payAt = await o.billing.start(t.account, t.plan, `${o.publicUrl}/billing/done`)
    tickets.drop(key) // only once the payment page exists, so a store error does not use the ticket up
    res.writeHead(303, { location: payAt, 'cache-control': 'no-store' }).end()
  }

  async function billingDone(res: ServerResponse, p: URLSearchParams): Promise<void> {
    const storeId = await o.billing.finish(p)
    // The page a buyer lands on is not proof of payment, and anyone can open it. So it only causes the
    // subscription to be read from the store, once: which account it belongs to is the store's answer.
    await o.stores.notice({ store: 'stripe', eventId: `return:${storeId}`, storeId }, now())
    page(res, '<h1>You are subscribed</h1><p>You can close this tab and go back to the chat.</p>')
  }

  /** Handles the request if it is one of this module's. `account` reads the bearer token. */
  return async function web(req: IncomingMessage, res: ServerResponse, account: () => string): Promise<boolean> {
    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://x')
    } catch {
      throw new HttpError(400, 'bad_request')
    }
    const at = `${req.method} ${url.pathname}`
    try {
      if (at === 'GET /signin') signInPage(res, url.searchParams)
      else if (at === 'POST /signin') await signIn(req, res)
      else if (at === 'POST /oauth/token') await token(req, res)
      else if (at === 'POST /oauth/revoke') await revoke(req, res)
      else if (at === 'GET /_plan/web/subscription') subscription(res, account())
      else if (at === 'POST /_plan/web/billing-page') await billingPage(req, res, account())
      else if (at === 'GET /billing') await billing(res, url.searchParams)
      else if (at === 'GET /billing/done') await billingDone(res, url.searchParams)
      // Free answers before any sign-in are not offered here, so the chat goes straight to the sign-in.
      else if (url.pathname.startsWith('/_plan/free/')) throw new HttpError(403, 'plan_free_refused')
      else if (at === 'POST /_plan/explore/seen') res.writeHead(204).end()
      else return false
    } catch (e) {
      const oauth = (e as { oauth?: string }).oauth
      if (!oauth) throw e
      res.writeHead(400, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        .end(JSON.stringify({ error: 'invalid_grant', error_description: oauth }))
    }
    return true
  }
}

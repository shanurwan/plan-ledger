import { createHash, randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Ledger, Outcome, UsageSource } from './ledger.ts'
import type { Limiter } from './limits.ts'
import { cost, isLevel, PLANS, STOP_SHARE, type Level, type Route, type Usage } from './plans.ts'
import { ask, BadQuestion, Refused, type Message } from './providers.ts'
import { HttpError, readBody } from './http.ts'
import { stripeSigned, type Stores } from './stores.ts'

const MIN_ANSWER = 256

export type Options = {
  ledger: Ledger
  stores: Stores
  routes: Record<Level, Route[]>
  perAccount: Limiter
  perSite: Limiter
  stripeSecret: string
  maxAnswer?: number
  firstByteMs?: number
  /** How long a reader may take to make room before its connection is closed. */
  stalledMs?: number
  /** More routes on the same server, such as the sign-in for websites. Returns true when it answered. */
  also?: (req: IncomingMessage, res: ServerResponse, account: () => string) => Promise<boolean>
  now?: () => number
}

export const hash = (s: string): string => createHash('sha256').update(s).digest('hex')

function parseChat(raw: string): { level: Level; messages: Message[]; maxTokens: number | undefined } {
  let b: any
  try {
    b = JSON.parse(raw)
  } catch {
    throw new HttpError(400, 'bad_json')
  }
  const roles = ['system', 'user', 'assistant']
  if (!isLevel(b?.model)) throw new HttpError(400, 'unknown_level')
  if (b.tools !== undefined) throw new HttpError(400, 'tools_not_supported')
  if (!Array.isArray(b.messages) || b.messages.length === 0) throw new HttpError(400, 'bad_messages')
  // Text arrives as a string or as a list of text parts. Images and files are not priced here, so they are refused.
  const text = (c: unknown): string => {
    if (typeof c === 'string') return c
    if (Array.isArray(c) && c.every((p) => p?.type === 'text' && typeof p.text === 'string')) return c.map((p) => p.text).join('\n')
    throw new HttpError(400, 'bad_messages')
  }
  const messages: Message[] = b.messages.map((m: any) => {
    if (!roles.includes(m?.role)) throw new HttpError(400, 'bad_messages')
    return { role: m.role, content: text(m.content) }
  })
  if (b.stream !== true) throw new HttpError(400, 'stream_only')
  const maxTokens = b.max_completion_tokens ?? b.max_tokens
  if (maxTokens !== undefined && !(Number.isInteger(maxTokens) && maxTokens > 0)) throw new HttpError(400, 'bad_max_tokens')
  // Only the fields we price are passed on.
  return { level: b.model, messages, maxTokens }
}

/** `settled` resolves once every answer has been charged, which can be after its connection has closed. */
export type Gateway = { server: Server; settled: () => Promise<void> }

export function createGateway(o: Options): Gateway {
  const now = o.now ?? Date.now
  const db = o.ledger.db
  const running = new Set<Promise<void>>()

  function signedIn(req: IncomingMessage): { account_id: string; site: string } {
    const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1]
    const who = bearer && db.prepare('SELECT account_id, site FROM tokens WHERE hash = ? AND expires_at > ?')
      .get(hash(bearer), now()) as { account_id: string; site: string } | undefined
    if (!who) throw new HttpError(401, 'plan_token_invalid')
    // A browser names the page it calls from, and a token is refused from any page but its own site's.
    // A program that is not a browser sends no Origin, so this does not bind a token someone has copied.
    const origin = req.headers.origin
    if (origin && origin !== who.site) throw new HttpError(401, 'plan_token_invalid')
    return who
  }

  /** What an account card needs: the plan, the share used, and when to show the 80 percent notice. */
  function plan(req: IncomingMessage, res: ServerResponse): void {
    const account = signedIn(req).account_id
    const may = o.stores.entitlement(account, now())
    if (!may.plan) throw new HttpError(402, 'plan_inactive')
    const b = db.prepare('SELECT spent FROM budgets WHERE account_id = ? AND period_start = ?')
      .get(account, may.periodStart) as { spent: number } | undefined
    const used = (b?.spent ?? 0) / may.budget
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      .end(JSON.stringify({ plan: may.plan, used, notice: used >= 0.8, paidTwice: may.paidTwice }))
  }

  async function chat(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const who = signedIn(req)
    const wait = o.perAccount.acquire(who.account_id, now())
    if (wait) throw new HttpError(429, 'plan_rate_limited', wait)
    try {
      const siteWait = o.perSite.acquire(who.site, now())
      if (siteWait) throw new HttpError(429, 'plan_site_rate_limited', siteWait)
      try {
        await answer(req, res, who.account_id)
      } finally {
        o.perSite.release(who.site)
      }
    } finally {
      o.perAccount.release(who.account_id)
    }
  }

  async function answer(req: IncomingMessage, res: ServerResponse, account: string): Promise<void> {
    const raw = await readBody(req)
    const { level, messages, maxTokens } = parseChat(raw)
    const may = o.stores.entitlement(account, now())
    if (!may.plan) throw new HttpError(402, 'plan_inactive')
    if (!PLANS[may.plan].levels.includes(level)) throw new HttpError(403, 'plan_level_not_included')
    const routes = o.routes[level]
    if (routes.length === 0) throw new HttpError(503, 'plan_service_unavailable')

    // A token is at least one byte, so the byte count is a ceiling on the input. It is held, not charged.
    const inputMost = messages.reduce((n, m) => n + Buffer.byteLength(m.content) + 16, 0)
    const inputPrice = Math.max(...routes.map((r) => r.price.input))
    const outputPrice = Math.max(...routes.map((r) => r.price.output))
    const wanted = Math.min(maxTokens ?? Infinity, o.maxAnswer ?? 4096)
    const key = req.headers['idempotency-key']
    let allowed = 0
    const held = o.ledger.reserve({
      account, key: typeof key === 'string' && key ? key : randomUUID(), bodyHash: hash(raw),
      period: may.periodStart, limit: may.budget, stopAllowance: may.budget * STOP_SHARE, now: now(),
    }, (room) => {
      // Near the end of a budget, shorten the answer instead of refusing it.
      allowed = Math.min(wanted, Math.floor((room - inputMost * inputPrice) / outputPrice))
      return allowed < Math.min(wanted, MIN_ANSWER) ? null : inputMost * inputPrice + allowed * outputPrice
    })
    if (!held.ok) {
      if (held.code === 'budget_reached') throw new HttpError(402, 'plan_budget_spent')
      if (held.code === 'key_in_use') throw new HttpError(409, held.code, 1)
      throw new HttpError(422, held.code)
    }

    let end = { charge: 0, stopLoss: 0, last: '' }
    try {
      end = await serve(res, held.id, routes, messages, allowed)
    } finally {
      o.ledger.settle(held.id, end.charge, end.stopLoss, now())
    }
    // Saved first, then announced: a client that saw the end of its answer can rely on the charge being stored.
    if (!res.destroyed) {
      if (!res.headersSent) start(res)
      res.end(end.last)
    }
  }

  /** Tries each route until one starts to answer. Returns what to charge and the last line to send. */
  async function serve(
    res: ServerResponse, requestId: string, routes: Route[], messages: Message[], maxTokens: number,
  ): Promise<{ charge: number; stopLoss: number; last: string }> {
    const inputGuess = Math.ceil(messages.reduce((n, m) => n + Buffer.byteLength(m.content), 0) / 4)
    let stopped = res.destroyed
    let abort = new AbortController()
    let onStop: Route['onStop'] = 'cancel'
    const closed = () => {
      stopped = true
      if (onStop === 'cancel') abort.abort()
    }
    res.on('close', closed)
    try {
      for (const route of routes) {
        if (stopped) break
        abort = new AbortController()
        onStop = route.onStop
        const attempt = o.ledger.startAttempt(requestId, route, { input: inputGuess, output: 0 }, now())
        const current = abort
        const slow = setTimeout(() => current.abort(), o.firstByteMs ?? 30_000)
        let usage: Usage | undefined
        let bytes = 0 // text the provider wrote, with any reasoning it streamed
        let before = 0 // the part of that written before the user stopped
        let shown = 0 // text passed on to the user
        let named = false
        let done = false
        let finish: 'stop' | 'length' = 'stop'
        let failure: unknown
        try {
          for await (const p of ask(route, messages, maxTokens, current.signal)) {
            clearTimeout(slow)
            if (p.ref && !named) {
              o.ledger.nameAttempt(attempt, p.ref)
              named = true
            }
            if (p.usage) usage = p.usage
            // Reasoning is not passed on, but it is counted: a stopped answer can be nearly all reasoning.
            const size = Buffer.byteLength(p.text ?? '') + Buffer.byteLength(p.reasoning ?? '')
            bytes += size
            if (!stopped) before += size
            if (p.text && !stopped) {
              shown += Buffer.byteLength(p.text)
              await send(res, requestId, p.text)
            }
            if (p.finish) finish = p.finish
            if (p.done) done = true
          }
        } catch (e) {
          failure = e
        } finally {
          clearTimeout(slow)
        }

        let outcome: Outcome
        if (failure instanceof Refused || failure instanceof BadQuestion) outcome = 'refused'
        else if (stopped) outcome = 'stopped'
        else if (done) outcome = 'completed'
        else outcome = named ? 'cut' : 'no_reply'
        const source: UsageSource = usage ? 'reported' : outcome === 'refused' ? 'none' : 'estimated'
        const guess = (text: number): Usage => source === 'none' ? { input: 0, output: 0 } : { input: inputGuess, output: Math.ceil(text / 4) }
        const counted = usage ?? guess(bytes)
        o.ledger.endAttempt(attempt, outcome, source, counted, route.price, now())

        if (failure instanceof BadQuestion) throw new HttpError(400, 'question_rejected')

        const ours = cost(counted, route.price)
        if (stopped) {
          // The question and what was written up to the stop, never more than it cost. Stopping before the
          // first word still pays for the question, or a long one could be sent for free without end.
          const charge = Math.min(cost(guess(before), route.price), ours)
          return { charge, stopLoss: ours - charge, last: '' }
        }
        // Nothing has reached the user, so the next route can still answer. This attempt is our cost, not theirs.
        if (shown === 0 && !done) continue
        if (!done) return { charge: ours, stopLoss: 0, last: 'data: {"error":{"code":"answer_cut"}}\n\n' }
        const ending = { id: requestId, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: finish }] }
        return { charge: ours, stopLoss: 0, last: `data: ${JSON.stringify(ending)}\n\ndata: [DONE]\n\n` }
      }
    } finally {
      res.off('close', closed)
    }
    if (stopped) return { charge: 0, stopLoss: 0, last: '' }
    throw new HttpError(503, 'plan_service_unavailable', 2)
  }

  function start(res: ServerResponse): void {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
  }

  async function send(res: ServerResponse, id: string, content: string): Promise<void> {
    if (!res.headersSent) start(res)
    const chunk = { id, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content } }] }
    if (res.write(`data: ${JSON.stringify(chunk)}\n\n`) || res.destroyed) return
    // A slow reader slows the provider down instead of filling our memory. One that stops reading is let go.
    await new Promise<void>((resolve) => {
      const stalled = setTimeout(() => res.destroy(), o.stalledMs ?? 30_000)
      const go = () => {
        clearTimeout(stalled)
        res.off('drain', go)
        res.off('close', go)
        resolve()
      }
      res.on('drain', go)
      res.on('close', go)
    })
  }

  async function stripe(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const raw = await readBody(req)
    if (!stripeSigned(raw, String(req.headers['stripe-signature'] ?? ''), o.stripeSecret, now())) {
      throw new HttpError(400, 'bad_signature')
    }
    const e = JSON.parse(raw)
    if (String(e.type).startsWith('customer.subscription.')) {
      await o.stores.notice({ store: 'stripe', eventId: e.id, storeId: e.data.object.id }, now())
    }
    res.writeHead(200).end()
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = req.url?.split('?')[0]
    // Tokens travel in a header and never in a cookie, so any origin may call: the token is what is checked.
    res.setHeader('access-control-allow-origin', '*')
    res.setHeader('access-control-expose-headers', 'retry-after')
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-methods': 'GET, POST', 'access-control-max-age': '600',
          'access-control-allow-headers': req.headers['access-control-request-headers'] ?? 'authorization, content-type',
        }).end()
      } else if (await o.also?.(req, res, () => signedIn(req).account_id)) return
      else if (req.method === 'POST' && path === '/v1/chat/completions') await chat(req, res)
      else if (req.method === 'GET' && path === '/v1/plan') plan(req, res)
      else if (req.method === 'POST' && path === '/webhooks/stripe') await stripe(req, res)
      else throw new HttpError(404, 'not_found')
    } catch (e) {
      const known = e instanceof HttpError ? e : new HttpError(500, 'internal')
      if (known.status === 500 && !res.destroyed) console.error(e)
      if (res.headersSent || res.destroyed) return void res.destroy()
      const headers: Record<string, string> = { 'content-type': 'application/json' }
      if (known.retryAfter) headers['retry-after'] = String(known.retryAfter)
      res.writeHead(known.status, headers).end(JSON.stringify({ error: { code: known.code, message: known.code.replaceAll('_', ' ') } }))
    }
  }

  const server = createServer((req, res) => {
    const job = handle(req, res)
    running.add(job)
    void job.finally(() => running.delete(job))
  })
  const settled = async () => {
    while (running.size > 0) await Promise.allSettled(running)
  }
  return { server, settled }
}

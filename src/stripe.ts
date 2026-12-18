// The few Stripe calls the gateway makes, without the SDK: read a subscription, and take a first payment
// through Stripe's hosted Checkout page.
import { HttpError } from './http.ts'
import { isPlan, type Plan } from './plans.ts'
import { fromStripe, type Fetcher } from './stores.ts'
import type { Billing } from './web.ts'

export function stripeClient(key: string): { fetch: Fetcher; billing: Billing } {
  async function call(method: 'GET' | 'POST', path: string, form: Record<string, string> = {}): Promise<any> {
    const body = new URLSearchParams(form)
    const get = method === 'GET'
    const res = await fetch(`https://api.stripe.com/v1/${path}${get && body.size ? `?${body}` : ''}`, {
      method, headers: { authorization: `Bearer ${key}` }, ...(!get && { body }), signal: AbortSignal.timeout(15_000),
    })
    if (!res.ok) {
      await res.body?.cancel()
      throw Object.assign(new Error(`Stripe answered ${res.status} to ${method} ${path.split('/')[0]}`), { status: res.status })
    }
    return res.json()
  }

  // The price of each plan is the active price whose metadata names it, looked for among the first 100.
  let prices: Promise<Partial<Record<Plan, string>>> | undefined
  const priceOf = async (plan: Plan): Promise<string> => {
    prices ??= call('GET', 'prices', { active: 'true', limit: '100' }).then((list) => {
      const found: Partial<Record<Plan, string>> = {}
      for (const p of list.data) if (isPlan(p.metadata?.plan)) found[p.metadata.plan as Plan] ??= p.id
      return found
    })
    const id = (await prices.catch((e) => {
      prices = undefined
      throw e
    }))[plan]
    if (!id) throw new Error(`no active Stripe price has metadata plan=${plan}`)
    return id
  }

  return {
    fetch: async (store, id) => {
      if (store !== 'stripe') throw new Error(`no ${store} client`)
      return fromStripe(await call('GET', `subscriptions/${encodeURIComponent(id)}`))
    },
    billing: {
      async start(account, plan, returnTo) {
        const session = await call('POST', 'checkout/sessions', {
          mode: 'subscription', 'line_items[0][price]': await priceOf(plan), 'line_items[0][quantity]': '1',
          'subscription_data[metadata][account_id]': account, client_reference_id: account,
          // Stripe fills in the id, so it is not URL-encoded here.
          success_url: `${returnTo}?session_id={CHECKOUT_SESSION_ID}`,
        })
        return session.url
      },
      async finish(query) {
        const id = query.get('session_id') ?? ''
        if (!/^cs_[\w]+$/.test(id)) throw new HttpError(400, 'bad_session')
        const session = await call('GET', `checkout/sessions/${id}`).catch((e: { status?: number }) => {
          if (e.status === 404) throw new HttpError(400, 'bad_session')
          throw e
        })
        // Only a session this gateway started names an account.
        if (typeof session.client_reference_id !== 'string') throw new HttpError(400, 'bad_session')
        if (session.status !== 'complete' || typeof session.subscription !== 'string') throw new HttpError(402, 'payment_not_complete')
        return session.subscription
      },
    },
  }
}

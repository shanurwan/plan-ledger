// Checks the paid path from outside, as a subscriber would use it. A process can be up while nobody can sign in,
// get an answer or be charged for one, so each of those is asked for directly.
//   BASE=https://… TOKEN=… node src/canary.ts     exits 1 if any check fails
import { pathToFileURL } from 'node:url'

export type Check = { name: string; ok: boolean; ms: number; detail: string }

export async function canary(base: string, token: string): Promise<Check[]> {
  const out: Check[] = []
  const check = async (name: string, fn: () => Promise<string>) => {
    const t = performance.now()
    let ok = true
    let detail: string
    try {
      detail = await fn()
    } catch (e) {
      ok = false
      detail = e instanceof Error ? e.message : String(e)
    }
    out.push({ name, ok, ms: Math.round(performance.now() - t), detail })
  }
  const call = (path: string, bearer: string, init: RequestInit = {}) =>
    fetch(base + path, { ...init, headers: { authorization: `Bearer ${bearer}` }, signal: AbortSignal.timeout(30_000) })
  const used = async (): Promise<number> => {
    const res = await call('/v1/plan', token)
    if (!res.ok) throw new Error(`plan answered ${res.status}`)
    return ((await res.json()) as { used: number }).used
  }

  let before = 0
  await check('sign-in', async () => {
    const bad = await call('/v1/plan', 'not-a-token')
    await bad.body?.cancel()
    if (bad.status !== 401) throw new Error(`a false token got ${bad.status}`)
    before = await used()
    return 'a valid token is accepted and a false one refused'
  })
  await check('answer', async () => {
    const res = await call('/v1/chat/completions', token, {
      method: 'POST', body: JSON.stringify({ model: 'quick', stream: true, max_tokens: 16, messages: [{ role: 'user', content: 'Reply with: ok' }] }),
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`gateway answered ${res.status}`)
    if (!text.includes('"content"') || !text.includes('[DONE]')) throw new Error('the answer was empty or cut')
    return 'an answer came back whole'
  })
  await check('metering', async () => {
    if ((await used()) <= before) throw new Error('the answer was not charged')
    return 'the answer was charged'
  })
  await check('billing events', async () => {
    const res = await fetch(`${base}/webhooks/stripe`, { method: 'POST', body: '{}', signal: AbortSignal.timeout(10_000) })
    await res.body?.cancel()
    if (res.status !== 400) throw new Error(`an unsigned event got ${res.status}`)
    return 'the endpoint is up and refuses an unsigned event'
  })
  return out
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { BASE, TOKEN } = process.env
  if (!BASE || !TOKEN) throw new Error('set BASE and TOKEN')
  const checks = await canary(BASE, TOKEN)
  for (const c of checks) console.log(`${c.ok ? 'ok  ' : 'FAIL'} ${c.name} (${c.ms} ms): ${c.detail}`)
  process.exitCode = checks.every((c) => c.ok) ? 0 : 1
}

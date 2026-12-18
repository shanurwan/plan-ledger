// What does a provider count when a streamed answer is closed early?
//   OPENROUTER_API_KEY=… node probe/stop.ts <out.json> <model> [<model> ...]
// For each model: one full answer, then stops at different points. Afterwards OpenRouter's own record of each
// generation is read back and set beside what the client saw.
import { writeFileSync } from 'node:fs'

const [outFile, ...models] = process.argv.slice(2)
const key = process.env.OPENROUTER_API_KEY
if (!key || !outFile || models.length === 0) throw new Error('usage: OPENROUTER_API_KEY=… node probe/stop.ts <out.json> <model> …')

const API = 'https://openrouter.ai/api/v1'
const PROMPT = 'Explain in plain prose how a bicycle works: frame, wheels, gears, brakes and steering. Write about 900 words.'
// 'reasoning': stop at the first piece of any kind. A number: stop after that many pieces of text.
type Stop = null | 'reasoning' | number
const STOPS: Stop[] = [null, 'reasoning', 5, 40, 120]
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

type Run = {
  model: string; stop: Stop; id: string | null; status: number; stoppedByUs: boolean
  textBytes: number; reasoningBytes: number; ms: number; error?: string; record?: unknown
}

async function run(model: string, stop: Stop): Promise<Run> {
  const abort = new AbortController()
  const t0 = performance.now()
  const out: Run = { model, stop, id: null, status: 0, stoppedByUs: false, textBytes: 0, reasoningBytes: 0, ms: 0 }
  let pieces = 0
  try {
    const res = await fetch(`${API}/chat/completions`, {
      method: 'POST', signal: abort.signal,
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, stream: true, max_tokens: 2500, reasoning: { effort: 'low' }, messages: [{ role: 'user', content: PROMPT }] }),
    })
    out.status = res.status
    if (!res.ok || !res.body) {
      out.error = (await res.text()).slice(0, 300)
      return out
    }
    const decoder = new TextDecoder()
    let buffer = ''
    read: for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.startsWith('data: ') || line === 'data: [DONE]') continue
        const e = JSON.parse(line.slice(6))
        out.id ??= e.id
        const d = e.choices?.[0]?.delta ?? {}
        out.reasoningBytes += Buffer.byteLength(d.reasoning ?? d.reasoning_content ?? '')
        if (d.content) {
          pieces++
          out.textBytes += Buffer.byteLength(d.content)
        }
        if (stop === 'reasoning' || (typeof stop === 'number' && pieces >= stop)) {
          out.stoppedByUs = true
          abort.abort()
          break read
        }
      }
    }
  } catch (e) {
    if (!out.stoppedByUs) out.error = String(e)
  }
  out.ms = Math.round(performance.now() - t0)
  return out
}

async function record(id: string): Promise<unknown> {
  for (let i = 0; i < 8; i++) {
    if (i > 0) await sleep(4000)
    const res = await fetch(`${API}/generation?id=${id}`, { headers: { authorization: `Bearer ${key}` } })
    if (res.ok) return ((await res.json()) as { data: unknown }).data
    await res.body?.cancel()
  }
  return null
}

const runs: Run[] = []
for (const model of models) {
  for (const stop of STOPS) {
    const r = await run(model, stop)
    runs.push(r)
    console.log(model, 'stop', stop, '→', r.status, r.error ?? `${r.textBytes} B text, ${r.reasoningBytes} B reasoning, ${r.ms} ms`)
    if (r.status === 429) break
    await sleep(3000)
  }
}
await sleep(20_000) // a closed stream could still be running at the provider
for (const r of runs) if (r.id) r.record = await record(r.id)
writeFileSync(outFile, JSON.stringify(runs, null, 1))

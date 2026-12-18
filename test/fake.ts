import { createHmac } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Level, Price, Route } from '../src/plans.ts'

export const PRICE: Price = { input: 250, output: 2_000 }

/** The last message tells the fake provider what to do. Faults hit only the provider named "a". */
export type Script = {
  tokens: number
  /** Reasoning tokens: billed as output but never shown. */
  hidden?: number
  fault?: 'refuse' | 'reject' | 'cut' | 'silent' | 'late_cut'
  pad?: string
}

// Real tokens are not a fixed number of bytes, so the fake ones are not either.
const WORDS = ['the', ' budget', ' of', ' a', ' subscriber', ' is', ' held', ' before', ' any', ' answer']

/**
 * A provider that keeps its own bill. What real providers do when a stream is closed early is not well
 * documented, so both answers are modelled: "generated" bills up to the stop, "full" bills the whole answer.
 */
export class FakeProvider {
  readonly bill = new Map<string, number>()
  readonly stopRule: 'generated' | 'full'
  readonly gapMs: number
  /** Stream the reasoning as some providers do, in place of hiding it. */
  streamsReasoning = false
  /** What to answer when the last message is not a script, as from a real chat page. */
  answers: Script = { tokens: 5 }
  readonly server: Server
  calls = 0
  #n = 0
  constructor(stopRule: 'generated' | 'full' = 'generated', gapMs = 1) {
    this.stopRule = stopRule
    this.gapMs = gapMs
    this.server = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c)
      this.calls++
      const body = JSON.parse(Buffer.concat(chunks).toString())
      const content: string = body.messages.at(-1).content
      const s: Script = content.startsWith('{') ? JSON.parse(content) : this.answers
      const fault = body.model === 'a' ? s.fault : undefined
      if (fault === 'refuse') return void res.writeHead(503).end()
      if (s.fault === 'reject') return void res.writeHead(400).end()
      if (fault === 'silent') return // accepts the call and never answers
      const id = `gen-${process.pid}-${++this.#n}`
      const input = Math.ceil(Buffer.byteLength(content) / 3.6)
      const hidden = s.hidden ?? 0
      const tokens = Math.min(s.tokens, body.max_completion_tokens - hidden)
      let open = true
      res.on('close', () => (open = false))
      const charge = (output: number) => this.bill.set(id, input * PRICE.input + output * PRICE.output)
      const line = (o: object) => res.write(`data: ${JSON.stringify({ id, ...o })}\n\n`)
      charge(hidden)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      line({ choices: [{ delta: { role: 'assistant', content: '' } }] })
      for (let i = 0; this.streamsReasoning && open && i < hidden; i++) {
        line({ choices: [{ delta: { reasoning: WORDS[i % WORDS.length] } }] })
        charge(i + 1)
        if (this.gapMs) await new Promise((r) => setTimeout(r, this.gapMs))
      }
      if (this.streamsReasoning && !open) return
      for (let i = 0; i < tokens; i++) {
        if (!open) break
        if (fault === 'cut' && i === Math.floor(tokens / 2)) return void res.destroy()
        line({ choices: [{ delta: { content: WORDS[i % WORDS.length] } }] })
        charge(hidden + i + 1)
        if (this.gapMs) await new Promise((r) => setTimeout(r, this.gapMs))
        else if (i % 500 === 499) await new Promise((r) => setImmediate(r))
      }
      if (!open) {
        if (this.stopRule === 'full') charge(hidden + tokens)
        return
      }
      if (fault === 'late_cut') return void res.destroy() // everything written, usage never sent
      line({ choices: [{ delta: {}, finish_reason: tokens < s.tokens ? 'length' : 'stop' }] })
      line({ choices: [], usage: { prompt_tokens: input, completion_tokens: hidden + tokens } })
      res.end('data: [DONE]\n\n')
    })
  }

  async listen(): Promise<string> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r))
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/v1/chat/completions`
  }

  close(): void {
    this.server.close()
    this.server.closeAllConnections()
  }

  lines(): { ref: string; cost: number }[] {
    return [...this.bill].map(([ref, cost]) => ({ ref, cost }))
  }
}

export function routes(url: string, onStop: Route['onStop'] = 'cancel'): Record<Level, Route[]> {
  const route = (model: string): Route => ({ provider: 'fake', kind: 'openai', url, key: 'k', model, price: PRICE, onStop })
  const both = [route('a'), route('b')]
  return { quick: both, smart: both, expert: both }
}

export function signStripe(raw: string, secret: string, now = Date.now()): string {
  const t = Math.floor(now / 1000)
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')}`
}

export type Reply = { status: number; code?: string; text: string; done: boolean; finish?: string; retryAfter?: string | null }

/** stopAfter: press Stop after this many pieces. dropAtEnd: lose the connection just before the end arrives. */
export async function chat(
  base: string, token: string, script: Script,
  o: { key?: string; stopAfter?: number; dropAtEnd?: boolean; model?: string; max?: number } = {},
): Promise<Reply> {
  const abort = new AbortController()
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST', signal: abort.signal,
    headers: { authorization: `Bearer ${token}`, ...(o.key && { 'idempotency-key': o.key }) },
    body: JSON.stringify({ model: o.model ?? 'quick', stream: true, messages: [{ role: 'user', content: JSON.stringify(script) }], ...(o.max && { max_tokens: o.max }) }),
  })
  if (!res.ok) {
    const e = (await res.json()) as { error: { code: string } }
    return { status: res.status, code: e.error.code, text: '', done: false, retryAfter: res.headers.get('retry-after') }
  }
  const out: Reply = { status: 200, text: '', done: false }
  const decoder = new TextDecoder()
  let buffer = ''
  let pieces = 0
  try {
    for await (const chunk of res.body!) {
      buffer += decoder.decode(chunk, { stream: true })
      const lines = buffer.split('\n\n')
      buffer = lines.pop() ?? ''
      for (const l of lines) {
        if (l === 'data: [DONE]') out.done = true
        else {
          const e = JSON.parse(l.slice(6))
          if (e.error) out.code = e.error.code
          else if (e.choices[0].finish_reason) out.finish = e.choices[0].finish_reason
          else out.text += e.choices[0].delta.content
          pieces++
        }
        if (o.stopAfter && pieces >= o.stopAfter) {
          abort.abort()
          return out
        }
        if (o.dropAtEnd && out.done) {
          out.done = false // the end was sent, but this client never saw it
          abort.abort()
          return out
        }
      }
    }
  } catch {
    // the connection was lost: the caller sees done = false
  }
  return out
}

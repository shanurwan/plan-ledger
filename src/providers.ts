import type { Route, Usage } from './plans.ts'

export type Message = { role: 'system' | 'user' | 'assistant'; content: string }
/** `reasoning` is text the model wrote for itself. It is billed as output, and only some providers stream it. */
export type Piece = { ref?: string; text?: string; reasoning?: string; usage?: Usage; finish?: 'stop' | 'length'; done?: boolean }

/** Nothing was generated: the provider was never reached, or turned the call away. Another route can be tried. */
export class Refused extends Error {}
/** The question itself was rejected. Every other route would be a waste of time. */
export class BadQuestion extends Error {}

const TURNED_AWAY = [401, 403, 404, 429, 503, 529]
const NEVER_SENT = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']

async function* events(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder()
  let buffer = ''
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true })
    const lines = buffer.split(/\r?\n/)
    buffer = lines.pop() ?? ''
    for (const line of lines) if (line.startsWith('data:')) yield line.slice(5).trim()
  }
}

export async function* ask(route: Route, messages: Message[], maxTokens: number, signal: AbortSignal): AsyncGenerator<Piece> {
  const openai = route.kind === 'openai'
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n')
  const payload = openai
    ? { model: route.model, messages, stream: true, stream_options: { include_usage: true }, max_completion_tokens: maxTokens }
    : { model: route.model, messages: messages.filter((m) => m.role !== 'system'), ...(system && { system }), stream: true, max_tokens: maxTokens }
  const auth: Record<string, string> = openai
    ? { authorization: `Bearer ${route.key}` }
    : { 'x-api-key': route.key, 'anthropic-version': '2023-06-01' }
  const res = await fetch(route.url, {
    method: 'POST', signal, body: JSON.stringify(payload), headers: { 'content-type': 'application/json', ...auth },
  }).catch((e: Error & { cause?: { code?: string } }) => {
    if (NEVER_SENT.includes(e.cause?.code ?? '')) throw new Refused(`${route.provider} could not be reached`)
    throw e
  })
  if (!res.ok || !res.body) {
    await res.body?.cancel()
    const why = `${route.provider} answered ${res.status}`
    if (TURNED_AWAY.includes(res.status)) throw new Refused(why)
    if (res.status < 500) throw new BadQuestion(why)
    throw new Error(why) // a 500 or 504 can come after work that will be billed
  }
  yield* openai ? readOpenAI(res.body) : readAnthropic(res.body)
}

async function* readOpenAI(body: ReadableStream<Uint8Array>): AsyncGenerator<Piece> {
  for await (const data of events(body)) {
    if (data === '[DONE]') {
      yield { done: true }
      return
    }
    const e = JSON.parse(data)
    if (e.error) throw new Error('provider error inside the stream')
    const piece: Piece = {}
    if (e.id) piece.ref = e.id
    const delta = e.choices?.[0]?.delta
    if (delta?.content) piece.text = delta.content
    const reasoning = delta?.reasoning ?? delta?.reasoning_content
    if (typeof reasoning === 'string' && reasoning) piece.reasoning = reasoning
    const finish = e.choices?.[0]?.finish_reason
    if (finish) piece.finish = finish === 'length' ? 'length' : 'stop'
    // completion_tokens already includes hidden reasoning.
    if (e.usage) piece.usage = { input: e.usage.prompt_tokens, output: e.usage.completion_tokens }
    yield piece
  }
}

async function* readAnthropic(body: ReadableStream<Uint8Array>): AsyncGenerator<Piece> {
  let input = 0
  for await (const data of events(body)) {
    const e = JSON.parse(data)
    if (e.type === 'message_start') {
      input = e.message.usage.input_tokens
      yield { ref: e.message.id }
    } else if (e.type === 'content_block_delta' && e.delta.type === 'text_delta') {
      yield { text: e.delta.text }
    } else if (e.type === 'content_block_delta' && e.delta.type === 'thinking_delta') {
      yield { reasoning: e.delta.thinking }
    } else if (e.type === 'message_delta') {
      // output_tokens is a running total, not an increment.
      yield {
        usage: { input, output: e.usage.output_tokens },
        ...(e.delta?.stop_reason && { finish: e.delta.stop_reason === 'max_tokens' ? 'length' : 'stop' }),
      }
    } else if (e.type === 'message_stop') {
      yield { done: true }
      return
    } else if (e.type === 'error') {
      throw new Error('provider error inside the stream')
    }
  }
}

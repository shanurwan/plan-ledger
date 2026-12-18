import type { IncomingMessage } from 'node:http'

export class HttpError extends Error {
  readonly status: number
  readonly code: string
  readonly retryAfter: number | undefined
  constructor(status: number, code: string, retryAfter?: number) {
    super(code)
    this.status = status
    this.code = code
    this.retryAfter = retryAfter
  }
}

export async function readBody(req: IncomingMessage, max = 1_000_000): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const c of req) {
    size += c.length
    if (size > max) throw new HttpError(413, 'body_too_large')
    chunks.push(c)
  }
  return Buffer.concat(chunks).toString('utf8')
}

// One gateway as its own process, so the drill can kill it. MODE=ledger is this project.
// MODE=simple is the baseline: forward the stream, and record the spend when the final usage arrives.
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { openDb } from '../src/db.ts'
import { createGateway } from '../src/gateway.ts'
import { Ledger } from '../src/ledger.ts'
import { Limiter } from '../src/limits.ts'
import { cost, type Usage } from '../src/plans.ts'
import { ask } from '../src/providers.ts'
import { Stores } from '../src/stores.ts'
import { PRICE, routes } from '../test/fake.ts'

const { MODE, DB, PORT, PROVIDER, ON_STOP } = process.env as Record<string, string>
const db = openDb(DB!)
const all = routes(PROVIDER!, ON_STOP === 'drain' ? 'drain' : 'cancel')

if (MODE === 'ledger') {
  const ledger = new Ledger(db)
  const recovered = ledger.recover(Date.now())
  const stores = new Stores(db, async () => {
    throw new Error('no store in this drill')
  })
  const { server } = createGateway({
    ledger, stores, routes: all, stripeSecret: 'unused', firstByteMs: 2_000,
    perAccount: new Limiter(1e9, 1e9), perSite: new Limiter(1e9, 1e9),
  })
  server.listen(Number(PORT), '127.0.0.1', () => process.send?.({ recovered }))
} else {
  db.exec('CREATE TABLE IF NOT EXISTS spend (id TEXT, idem_key TEXT, cost INTEGER) STRICT')
  const insert = db.prepare('INSERT INTO spend VALUES (?, ?, ?)')
  createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    for (const route of all.quick) {
      const abort = new AbortController()
      const closed = () => abort.abort()
      res.on('close', closed)
      const slow = setTimeout(closed, 2_000)
      let usage: Usage | undefined
      try {
        for await (const p of ask(route, body.messages, 4096, abort.signal)) {
          clearTimeout(slow)
          if (!res.headersSent && p.text) res.writeHead(200)
          if (p.text) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: p.text } }] })}\n\n`)
          if (p.usage) usage = p.usage
        }
        if (usage) insert.run(randomUUID(), String(req.headers['idempotency-key']), cost(usage, PRICE))
        res.off('close', closed)
        return void res.end('data: [DONE]\n\n')
      } catch {
        clearTimeout(slow)
        res.off('close', closed)
        if (res.destroyed) return
        // Same message as the ledger gateway, so a cut answer costs both the same number of retries.
        if (res.headersSent) return void res.end('data: {"error":{"code":"answer_cut"}}\n\n')
      }
    }
    res.writeHead(503).end('{"error":{"code":"no_provider"}}')
  }).listen(Number(PORT), '127.0.0.1', () => process.send?.({ recovered: 0 }))
}

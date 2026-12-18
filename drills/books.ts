// Sends the same faulty traffic through two gateways and compares their books with the provider's bill.
//   node drills/books.ts [requests] [generated|full] [seed]
import { fork, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDb } from '../src/db.ts'
import { hash } from '../src/gateway.ts'
import { Ledger } from '../src/ledger.ts'
import { USD } from '../src/plans.ts'
import { chat, FakeProvider, type Reply, type Script } from '../test/fake.ts'

const total = Number(process.argv[2] ?? 5_000)
const stopRule = process.argv[3] === 'full' ? 'full' : 'generated'
const seed = Number(process.argv[4] ?? 1)
const ACCOUNTS = 100
const WORKERS = 60
const KILLS = 5

type Kind = 'normal' | 'stop' | 'lost_reply' | 'refuse' | 'cut' | 'late_cut' | 'silent'
const MIX: [Kind, number][] = [['normal', 0.72], ['stop', 0.12], ['lost_reply', 0.05], ['refuse', 0.05], ['cut', 0.03], ['late_cut', 0.02], ['silent', 0.01]]

function random(s: number): () => number {
  return () => {
    s = (s + 0x6d2b79f5) | 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }
}

type Job = { key: string; token: string; kind: Kind; script: Script; stopAfter: number }
function plan(): Job[] {
  const rnd = random(seed)
  return Array.from({ length: total }, (_, i) => {
    let p = rnd()
    const kind = MIX.find(([, w]) => (p -= w) < 0)?.[0] ?? 'normal'
    const tokens = 20 + Math.floor(rnd() * 180)
    const script: Script = { tokens, hidden: rnd() < 0.3 ? Math.floor(rnd() * 300) : 0, pad: 'x'.repeat(Math.floor(rnd() * 800)) }
    if (kind === 'refuse' || kind === 'cut' || kind === 'late_cut' || kind === 'silent') script.fault = kind
    return { key: `req-${i}`, token: `tok-${i % ACCOUNTS}`, kind, script, stopAfter: 1 + Math.floor(rnd() * tokens * 0.8) }
  })
}

async function run(mode: 'simple' | 'ledger', port: number, onStop: 'cancel' | 'drain' = 'cancel') {
  const dir = mkdtempSync(join(tmpdir(), 'plan-ledger-'))
  const DB = join(dir, 'books.db')
  const db = openDb(DB)
  const now = Date.now()
  for (let i = 0; i < ACCOUNTS; i++) {
    db.prepare('INSERT INTO tokens (hash, account_id, site, expires_at) VALUES (?, ?, ?, ?)').run(hash(`tok-${i}`), `acc-${i}`, 'https://a.example', now + 86_400_000)
    db.prepare("INSERT INTO subscriptions VALUES ('stripe', ?, ?, 'max', 'active', ?, ?, NULL, NULL, ?)").run(`sub-${i}`, `acc-${i}`, now, now + 30 * 86_400_000, now)
  }
  const provider = new FakeProvider(stopRule)
  const PROVIDER = await provider.listen()
  let recovered = 0
  const boot = async (): Promise<ChildProcess> => {
    const child = fork(join(import.meta.dirname, 'serve.ts'), { env: { ...process.env, MODE: mode, DB, PORT: String(port), PROVIDER, ON_STOP: onStop } })
    const [ready] = (await once(child, 'message')) as [{ recovered: number }]
    recovered += ready.recovered
    return child
  }
  let child = await boot()

  const jobs = plan()
  const base = `http://127.0.0.1:${port}`
  let next = 0
  let finished = 0
  let unserved = 0
  const attempt = async (j: Job, first: boolean): Promise<Reply | undefined> => {
    try {
      return await chat(base, j.token, j.script, {
        key: j.key, ...(first && j.kind === 'stop' && { stopAfter: j.stopAfter }), dropAtEnd: first && j.kind === 'lost_reply',
      })
    } catch {
      return undefined // the gateway is down or the connection was lost
    }
  }
  const worker = async () => {
    for (let j = jobs[next++]; j; j = jobs[next++]) {
      let r = await attempt(j, true)
      // Anyone who did not press Stop and did not get an ending tries again, as a client would.
      for (let n = 0; n < 40 && j.kind !== 'stop' && !r?.done && !r?.code?.startsWith('answer_') && r?.code !== 'key_spent'; n++) {
        await new Promise((ok) => setTimeout(ok, 50))
        r = await attempt(j, false)
      }
      if (j.kind !== 'stop' && !r?.done && r?.code !== 'answer_cut') unserved++
      finished++
    }
  }
  const started = performance.now()
  const workers = Promise.all(Array.from({ length: WORKERS }, worker))
  for (let k = 1; k <= KILLS; k++) {
    while (finished < (total * k) / (KILLS + 1)) await new Promise((r) => setTimeout(r, 5))
    const gone = once(child, 'exit')
    child.kill('SIGKILL')
    await gone
    child = await boot()
  }
  await workers
  const seconds = (performance.now() - started) / 1000
  await new Promise((r) => setTimeout(r, 2_500)) // let the last stopped answers settle
  const gone = once(child, 'exit')
  child.kill('SIGTERM')
  await gone

  const bill = provider.lines()
  const billed = bill.reduce((n, l) => n + l.cost, 0)
  const get = (sql: string) => (db.prepare(sql).get() as { n: number }).n
  let result: Record<string, unknown>
  const broken: string[] = []
  if (mode === 'simple') {
    const recorded = get('SELECT coalesce(sum(cost), 0) AS n FROM spend')
    result = {
      'answers on the provider bill': bill.length, 'answers in our books': get('SELECT count(*) AS n FROM spend'),
      'bill not in our books': pct(billed - recorded, billed),
      'questions charged for more than one answer': get('SELECT count(*) AS n FROM (SELECT 1 FROM spend GROUP BY idem_key HAVING count(*) > 1)'),
    }
  } else {
    const r = new Ledger(db).reconcile('fake', bill)
    const byOutcome = db.prepare(`SELECT outcome, sum(max(0, billed - cost)) AS n FROM attempts
      WHERE billed IS NOT NULL GROUP BY outcome`).all() as { outcome: string; n: number }[]
    // These must be zero however bad the traffic was.
    const rules = {
      'questions charged for more than one answer': get(`SELECT count(*) AS n FROM requests AS r
        WHERE charged > (SELECT coalesce(max(cost), 0) FROM attempts AS a WHERE a.request_id = r.id)`),
      'finished answers that differ from the bill': get("SELECT count(*) AS n FROM attempts WHERE outcome = 'completed' AND billed IS NOT cost"),
      'budgets that do not match their charges': get(`SELECT count(*) AS n FROM budgets AS b WHERE held != 0 OR spent !=
        (SELECT coalesce(sum(charged), 0) FROM requests AS r WHERE r.account_id = b.account_id AND r.period_start = b.period_start)`),
      'questions never answered': unserved,
    }
    for (const [rule, n] of Object.entries(rules)) if (n !== 0) broken.push(`${rule}: ${n}`)
    result = {
      'answers on the provider bill': bill.length, 'answers in our books': bill.length - r.untraced.length,
      'bill not in our books': pct(r.under + r.untracedCost, billed),
      'of that, found by reconciling': pct(r.under, billed),
      'of that, no record at all': pct(r.untracedCost, billed),
      'recorded too high': pct(r.over, billed),
      'recorded too low, by outcome': Object.fromEntries(byOutcome.map((o) => [o.outcome, pct(o.n, billed)])),
      ...rules,
      'holds given back after a crash': recovered,
      'our cost that users were not charged for': pct(billed - get('SELECT sum(charged) AS n FROM requests'), billed),
    }
  }
  db.close()
  provider.close()
  rmSync(dir, { recursive: true })
  if (broken.length) {
    console.error('BROKEN', broken)
    process.exitCode = 1
  }
  return { gateway: mode, onStop, 'provider bill in US$': (billed / USD).toFixed(4), 'questions never answered': unserved, ...result, seconds: Math.round(seconds) }
}

const pct = (part: number, whole: number) => `${((100 * part) / whole).toFixed(2)}%`

console.log(JSON.stringify({ requests: total, stopRule, seed, kills: KILLS, node: process.version }))
console.log(await run('simple', 4101))
console.log(await run('ledger', 4102))
console.log(await run('ledger', 4103, 'drain'))

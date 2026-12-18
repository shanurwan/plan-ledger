// A page built with AI Connect whose plan is served by plan-ledger in place of TensorPass's gateway.
// The only change from a normal integration is `planGateway`.
import { StrictMode, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { AiConnect } from '@tensorpass/aiconnect'
import { AiChatInline, AiConnectProvider } from '@tensorpass/aiconnect-react'
import '@tensorpass/aiconnect-react/styles.css'
import './demo.css'

const GATEWAY = (import.meta.env.VITE_GATEWAY as string | undefined) ?? 'http://localhost:8787'
const client = new AiConnect({ siteKey: 'pk_demo', planGateway: GATEWAY, signInCallback: '/callback.html' })

type Attempt = { model: string; outcome: string; usage: string; tokens: number; cost: number }
type Row = { id: string; state: string; charged: number; attempts: Attempt[] }
type Books = { spent: number; held: number; stopLoss: number; budget: number; cost: number; requests: Row[] }

const usd = (nano: number) => `$${(nano / 1e9).toFixed(6)}`

/** The gateway's books, read from the demo server every second. Not part of AI Connect. */
function Ledger() {
  const [books, setBooks] = useState<Books | null>(null)
  useEffect(() => {
    const read = () => fetch(`${GATEWAY}/dev/ledger`).then((r) => r.json()).then(setBooks, () => setBooks(null))
    read()
    const timer = setInterval(read, 1000)
    return () => clearInterval(timer)
  }, [])
  if (!books) return <p className="muted">The gateway is not answering on {GATEWAY}.</p>
  return (
    <>
      <dl>
        <dt>Charged to the plan</dt><dd data-testid="spent">{usd(books.spent)}</dd>
        <dt>What it cost us</dt><dd data-testid="cost">{usd(books.cost)}</dd>
        <dt>Held for open answers</dt><dd>{usd(books.held)}</dd>
        <dt>Lost to stopped answers</dt><dd data-testid="stop-loss">{usd(books.stopLoss)}</dd>
        <dt>Budget</dt><dd>{usd(books.budget)}</dd>
      </dl>
      <table>
        <thead><tr><th>Question</th><th>Charged</th><th>Attempts (outcome, tokens, cost)</th></tr></thead>
        <tbody>
          {books.requests.map((r) => (
            <tr key={r.id} data-testid="request">
              <td>{r.id.slice(0, 8)}</td>
              <td>{r.state === 'open' ? 'open' : usd(r.charged)}</td>
              <td>{r.attempts.map((a, i) => (
                <div key={i} data-outcome={a.outcome}>{a.model} · {a.outcome} · {a.tokens} tok ({a.usage}) · {usd(a.cost)}</div>
              ))}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  )
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <main>
      <section>
        <h1>AI Connect on plan-ledger</h1>
        <p className="muted">The chat is AI Connect's own component. Its plan sign-in, tokens and answers come from plan-ledger.</p>
        <AiConnectProvider client={client} locale="en">
          <AiChatInline system="You answer briefly and plainly." suggestions={['Explain how a bicycle stays upright, in detail.']} />
        </AiConnectProvider>
      </section>
      <aside>
        <h2>The gateway's books</h2>
        <Ledger />
      </aside>
    </main>
  </StrictMode>,
)

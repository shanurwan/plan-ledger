# plan-ledger

A streaming AI gateway for flat-price plans. The plan has a fixed price and the models behind it do not, so two numbers matter for every question: what it cost us, and what the user was charged. plan-ledger keeps them as separate records, so that a stop, a retry, a failover or a crash cannot mix them up.

TypeScript on Node.js 24, SQLite, no runtime dependencies.

## What happens when things go wrong

The drill sends 5,000 questions through a gateway while users press Stop, answers are cut half way, replies are lost, a provider refuses or goes silent, and the gateway is killed with `kill -9` five times. The provider is simulated and keeps its own bill. Afterwards the books are compared with that bill.

The baseline does the simplest thing that works on a good day: it records the spend when the final usage arrives, and has no idempotency keys.

| | Simple gateway | plan-ledger, cancel on Stop | plan-ledger, drain on Stop |
| --- | --- | --- | --- |
| Provider cost missing from the books | 14.4–19.8% | 5.2–8.7% | 3.5–5.2% |
| of that, with no record at all | not traceable | 0.2–1.4% | 0.3–0.8% |
| Questions charged for more than one answer | 223–250 | 0 | 0 |
| Finished answers that differ from the bill | not traceable | 0 | 0 |

Ranges cover three seeds and two billing rules, because it is not well documented what providers bill for a closed stream: the tokens written so far, or the whole answer. Percentages are of the provider's bill. Failures are far more common here than in real traffic, so these numbers compare designs and do not predict a loss.

Most of what plan-ledger gets wrong at first is found by `reconcile`, which sets each attempt against its line on the provider's bill. What stays unexplained is calls that were in flight at a `kill -9`, before the provider's id for them was saved.

## How it decides

- **Hold first, then call.** The most an answer can cost is held from the budget in one transaction before a provider is called. Parallel requests cannot spend the same money. Near the end of a budget the answer is shortened, and `finish_reason` says so.
- **One question, one charge.** Every provider call is a row in `attempts`. Every question is a row in `requests`, with one charge. Failed attempts are our cost.
- **A lost reply can be retried.** Answers are not stored, so the same `Idempotency-Key` generates the answer again: we pay twice, the user once. Three runs and ten minutes bound that. A try lost to our own crash is given back.
- **Stop charges for what arrived:** the question and the text the user received. `cancel` closes the provider's stream and estimates the cost; `drain` reads it to the end and knows the cost. What stopped answers cost beyond the charge is tracked for each account. Past 10% of the budget it counts against the plan, so stopping late cannot be used to get hidden reasoning for free.
- **Failover only before the first word.** After that, another model would continue someone else's sentence.
- **A store event is only a hint.** Events come late, twice and out of order, so the subscription is always read from the store. An event is marked as handled after that read is saved, never before.
- **One user, one plan.** Stripe, App Store and Google Play subscriptions become one entitlement: the highest plan wins, and paying twice is flagged.
- **An unpaid renewal opens 10% of the new budget** for three days, not all of it.

## Checking it from outside

`src/canary.ts` uses the paid path as a subscriber would. A process can be up while nobody can sign in, get an answer or be charged for one.

```
$ BASE=https://plan.example TOKEN=… node src/canary.ts
```

It checks the sign-in, a whole answer, that the answer was charged, and that the billing endpoint refuses an unsigned event. It exits 1 and names the part that failed.

## Run it

```
npm ci
npm test                        # 34 tests
npm run drill -- 5000 full 1    # requests, billing rule, seed; exits 1 if a rule is broken
```

To serve real providers, copy `routes.example.json`, set the model names and prices, and set `ROUTES`, `DB`, `STRIPE_KEY`, `STRIPE_WEBHOOK_SECRET` and the provider keys. Prices are nano-dollars per token: US$1 per million tokens is 1000. The plan of a Stripe price is read from its `plan` metadata.

## Limits

- The results above come from a simulated provider. Stripe, App Store and Google Play are tested with sample payloads, not against the live services.
- Only Stripe has a webhook endpoint. App Store and Google Play have the mapping and the entitlement rules, but not the signature checks or API clients.
- A Stripe refund does not end a plan. Cancel the subscription with it.
- `reconcile` needs a bill with a line for each answer. Where a provider only reports totals, it cannot name the answer that differs.
- One process for each database. Crash recovery gives back every open hold, so a second process would lose its holds.
- Tokens are looked up, not issued: there is no sign-in page here.
- Plan budgets and prices are examples.

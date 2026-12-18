# plan-ledger

A streaming AI gateway for flat-price plans. The plan has a fixed price and the models behind it do not, so two numbers matter for every question: what it cost us, and what the user was charged. plan-ledger keeps them as separate records, so that a stop, a retry, a failover or a crash cannot mix them up.

TypeScript on Node.js 24, SQLite, no runtime dependencies.

## With AI Connect

[AI Connect](https://github.com/tensorpass/aiconnect) is TensorPass's open source SDK for website chat. A visitor with no wallet can sign in to a plan from the page, and the SDK then talks to a plan gateway. `demo/` is a page built with the SDK's own packages from npm, `@tensorpass/aiconnect` and `@tensorpass/aiconnect-react` 0.1.24, with one option changed: `planGateway` points at plan-ledger.

![The chat after a stopped answer, beside the gateway's books](docs/demo-stopped.png)

plan-ledger speaks the protocol the SDK expects, read from the SDK's source: a sign-in page opened with the site's key and a PKCE challenge, a token that lasts 15 minutes and that a browser on any other site is refused with, a refresh token that works once and ends the whole sign-in if it is seen twice, the list of plans, a billing page, and the gateway's refusal codes such as `plan_inactive` and `plan_budget_spent`. The SDK did not need a change.

A browser test in `demo/e2e` drives the whole visit: sign in, get refused for having no plan, see the SDK's plans card with the gateway's prices, subscribe, receive the answer the SDK kept, stop a second answer, and sign out. It runs in CI against the simulated provider. The screenshot is the same test with a free model on OpenRouter.

```
cd demo && npm ci
npm run gateway     # plan-ledger on :8787 with a simulated provider and no payment step
npm run dev         # the page on http://localhost:5173
```

Set `OPENROUTER_API_KEY` and `MODEL` for real answers, and `STRIPE_KEY` to a sandbox key to pay by hand through Stripe Checkout.

This is a stand-in for building and testing an AI Connect integration against a gateway whose failures you control. It is not TensorPass's gateway and knows nothing of how that one works inside. The sign-in page takes any email address without checking it, the page's chat cannot use tools or images, and the free answers the SDK offers before sign-in are turned off.

## What happens when things go wrong

The drill sends 5,000 questions through a gateway while users press Stop, answers are cut half way, replies are lost, a provider refuses or goes silent, and the gateway is killed with `kill -9` five times. The provider is simulated and keeps its own bill. Afterwards the books are compared with that bill.

The baseline does the simplest thing that works on a good day: it records the spend when the final usage arrives, and has no idempotency keys.

| | Simple gateway | plan-ledger, cancel on Stop | plan-ledger, drain on Stop |
| --- | --- | --- | --- |
| Provider cost missing from the books | 14.4–20.0% | 5.2–8.7% | 3.5–5.2% |
| of that, with no record at all | not traceable | 0.2–1.4% | 0.3–0.8% |
| Questions charged for more than one answer | 223–250 | 0 | 0 |
| Finished answers that differ from the bill | not traceable | 0 | 0 |

Ranges cover three seeds and two billing rules, because it is not well documented what providers bill for a closed stream: the tokens written so far, or the whole answer. Percentages are of the provider's bill. Failures are far more common here than in real traffic, so these numbers compare designs and do not predict a loss.

Most of what plan-ledger gets wrong at first is found by `reconcile`, which sets each attempt against its line on the provider's bill. What stays unexplained is calls that were in flight at a `kill -9`, before the provider's id for them was saved.

## What a real stop costs

`probe/stop.ts` closes real streams at different points and then reads the provider's record of each one through OpenRouter. On 19 December 2026 I ran it on free models, so every cost is US$0 and the numbers below are token counts. The data is in `probe/results-2026-12-19.json`.

| Stopped after | Model | Text seen | Output tokens counted | of which reasoning |
| --- | --- | --- | --- | --- |
| 5 pieces of text | nemotron-3.5-lightning | 40 bytes | 804 | 793 |
| 5 pieces of text | nemotron-3.5-lightning | 61 bytes | 1,009 | 993 |
| 5 pieces of text | nemotron-3.5-lightning | 69 bytes | 721 | 694 |
| 40 pieces of text | nemotron-3.5-lightning | 446 bytes | 1,126 | 1,008 |
| 40 pieces of text | nemotron-3.5-lightning | 457 bytes | 1,182 | 1,067 |
| 40 pieces of text | nemotron-3.5-lightning | 376 bytes | 1,087 | 992 |
| 5 pieces of text | nemotron-3-ultra | 48 bytes | 91 | 71 |
| 40 pieces of text | nemotron-3-ultra | 560 bytes | 203 | 63 |

- **Closing the stream did stop the count.** In five stops at the first piece, on three providers (Nvidia, Liquid, Recursive), 1 to 17 output tokens were counted, where the full answers ran to the 2,500 limit.
- **The text a user saw says little about the cost.** In the eight stops above, an estimate from the visible text alone covers 1% to 69% of the tokens counted. These models stream their reasoning, and an estimate that counts those bytes too lands within 0.5% to 10.4% of the provider's count, always below it.
- **An answer can be all reasoning.** Ten answers ran to the limit of 2,500 tokens. Nine of them, on all three providers, showed no text at all.

This changed the code: the gateway now counts streamed reasoning in the cost of a stopped answer and in what the user is charged for it. It is a small sample of free models on one day. It says nothing yet about providers that keep their reasoning hidden, where only `drain` or the bill can tell the cost, or about what a paid provider puts on an invoice.

## Against Stripe's sandbox

`probe/stripe-sandbox.ts` runs the subscription rules against Stripe's API in a sandbox, with a test clock to move time. On 19 December 2026 (API version 2026-12-16) all eight checks passed:

- a new subscription gives its plan, and a move up takes effect at once
- the move up keeps the period, so what was already spent still counts
- Stripe's own events for the subscription, replayed newest first and each one twice, end in the same plan
- a renewal whose card fails turns `past_due`, opens 10% of the new budget, and gives nothing after three days
- a cancelled subscription gives no plan

## How it decides

- **Hold first, then call.** The most an answer can cost is held from the budget in one transaction before a provider is called. Parallel requests cannot spend the same money. Near the end of a budget the answer is shortened, and `finish_reason` says so.
- **One question, one charge.** Every provider call is a row in `attempts`. Every question is a row in `requests`, with one charge. Failed attempts are our cost.
- **A lost reply can be retried.** Answers are not stored, so the same `Idempotency-Key` generates the answer again: we pay twice, the user once. Three runs and ten minutes bound that. A try lost to our own crash is given back.
- **Stop charges for what was written:** the question, and the text and streamed reasoning up to the stop. `cancel` closes the provider's stream and estimates the cost; `drain` reads it to the end and knows the cost. What stopped answers cost beyond the charge is tracked for each account. Past 10% of the budget it counts against the plan, so stopping late cannot be used to get reasoning that was never streamed for free.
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
npm test                        # 49 tests
npm run drill -- 5000 full 1    # requests, billing rule, seed; exits 1 if a rule is broken
```

To serve real providers, copy `routes.example.json`, set the model names and prices, and set `ROUTES`, `DB`, `STRIPE_KEY`, `STRIPE_WEBHOOK_SECRET`, `ACCOUNT_SECRET` and the provider keys. For websites, set `SITES` to the site keys and their origins, and `PUBLIC_URL` to the gateway's own address. Prices are nano-dollars per token: US$1 per million tokens is 1000. The plan of a Stripe price is read from its `plan` metadata.

## Limits

- The drill results come from a simulated provider.
- The Stripe run reads subscriptions from the sandbox API. It does not receive webhooks, so the signature check is tested only against Stripe's documented scheme. App Store and Google Play are tested with sample payloads.
- Only Stripe has a webhook endpoint. App Store and Google Play have the mapping and the entitlement rules, but not the signature checks or API clients.
- A Stripe refund does not end a plan. Cancel the subscription with it.
- `reconcile` needs a bill with a line for each answer. Where a provider only reports totals, it cannot name the answer that differs.
- One process for each database. Crash recovery gives back every open hold, so a second process would lose its holds.
- The sign-in page for websites is a development one: it does not verify the email address. With a sandbox key the demo opened Stripe Checkout with the right plan and price. The return from a finished payment has not been run: Stripe's page carries a bot check, and the browser test stops in front of it.
- Plan budgets and prices are examples.

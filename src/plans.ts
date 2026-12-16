// Money is an integer number of nano-dollars. US$1 per million tokens is 1,000 nano-dollars per token.
export const USD = 1_000_000_000

export type Plan = 'light' | 'pro' | 'max'
export type Level = 'quick' | 'smart' | 'expert'
export type Price = { input: number; output: number } // nano-dollars per token
export type Usage = { input: number; output: number } // output includes hidden reasoning
export type Route = {
  provider: string
  kind: 'openai' | 'anthropic'
  url: string
  key: string
  model: string
  price: Price
  // What to do upstream when the user presses Stop. "cancel" closes the provider's stream and has to
  // estimate the usage. "drain" reads it to the end: the usage is exact, and we pay for the whole answer.
  // Either way the user is charged for the question and the text that reached them.
  onStop: 'cancel' | 'drain'
}

// Example figures. `budget` is the provider cost a plan may use in one period.
export const PLANS: Record<Plan, { rank: number; budget: number; levels: Level[] }> = {
  light: { rank: 1, budget: 3 * USD, levels: ['quick'] },
  pro: { rank: 2, budget: 12 * USD, levels: ['quick', 'smart'] },
  max: { rank: 3, budget: 30 * USD, levels: ['quick', 'smart', 'expert'] },
}

/** Part of a budget that may be used while a renewal is unpaid. */
export const UNPAID_SHARE = 0.1
/** Part of a budget we absorb in stopped answers before more of it counts against the user. */
export const STOP_SHARE = 0.1

export const isPlan = (v: unknown): v is Plan => typeof v === 'string' && Object.hasOwn(PLANS, v)
export const isLevel = (v: unknown): v is Level => v === 'quick' || v === 'smart' || v === 'expert'
export const cost = (u: Usage, p: Price): number => u.input * p.input + u.output * p.output

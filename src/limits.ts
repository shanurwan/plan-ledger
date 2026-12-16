/** Token bucket plus a cap on simultaneous answers, keyed by who is asking and never by IP address. */
export class Limiter {
  readonly perMinute: number
  readonly parallel: number
  #buckets = new Map<string, { tokens: number; at: number; active: number }>()
  constructor(perMinute: number, parallel: number) {
    this.perMinute = perMinute
    this.parallel = parallel
  }

  /** Returns 0 when allowed, or the seconds to wait. Call release() once for each 0. */
  acquire(key: string, now: number): number {
    if (this.#buckets.size > 10_000) this.#forgetIdle(now)
    const b = this.#buckets.get(key) ?? { tokens: this.perMinute, at: now, active: 0 }
    this.#buckets.set(key, b)
    b.tokens = Math.min(this.perMinute, b.tokens + ((now - b.at) / 60_000) * this.perMinute)
    b.at = now
    if (b.active >= this.parallel) return 1
    if (b.tokens < 1) return Math.ceil(((1 - b.tokens) * 60) / this.perMinute)
    b.tokens--
    b.active++
    return 0
  }

  release(key: string): void {
    const b = this.#buckets.get(key)
    if (b) b.active--
  }

  #forgetIdle(now: number): void {
    for (const [key, b] of this.#buckets) if (b.active === 0 && now - b.at > 60_000) this.#buckets.delete(key)
  }
}

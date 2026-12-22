/** Fixed-window in-memory limiter. Per process, which is fine for one api instance. */
export class RateLimiter {
  private hits = new Map<string, { start: number; count: number }>();
  constructor(
    private max: number,
    private windowMs: number,
  ) {}

  /** True if this call is allowed. */
  allow(key: string, now = Date.now()): boolean {
    if (this.hits.size > 10_000) this.hits.clear(); // crude memory bound
    const h = this.hits.get(key);
    if (!h || now - h.start >= this.windowMs) {
      this.hits.set(key, { start: now, count: 1 });
      return true;
    }
    return ++h.count <= this.max;
  }
}

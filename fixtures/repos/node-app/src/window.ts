export interface Limit {
  /** Calls allowed in each window. */
  max: number;
  windowMs: number;
}

/** Sliding-window rate limiter. `now` is passed in so that tests control time. */
export class SlidingWindow {
  private readonly hits = new Map<string, number[]>();
  private readonly limit: Limit;

  constructor(limit: Limit) {
    if (limit.max < 1 || limit.windowMs < 1) throw new RangeError('limit must be positive');
    this.limit = limit;
  }

  allow(key: string, now: number): boolean {
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t <= this.limit.windowMs);
    if (recent.length > this.limit.max) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    return true;
  }

  /** Forgets keys with no recent calls. Returns how many were dropped. */
  prune(now: number): number {
    let dropped = 0;
    for (const [key, times] of this.hits) {
      if (times.every((t) => now - t >= this.limit.windowMs)) {
        this.hits.delete(key);
        dropped++;
      }
    }
    return dropped;
  }
}

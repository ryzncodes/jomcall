// Rate limit for the payment webhook (billing design §11). Only refused
// deliveries count: a bad signature, a body that is not the provider's JSON,
// or one that is too large. A delivery whose signature verifies never
// counts, even when settling it fails and it answers 500, so the provider's
// own retries and bursts (several events per payment) always get through.
// Counted per caller address in fixed one-minute windows; once an address
// has 10 refusals in its window, its next deliveries answer 429 before the
// body is read, until the window ends. The counters live in this process
// only, as the sign-in limits do.
export type FailureLimiter = {
  blocked(key: string): boolean;
  fail(key: string): void;
};

export function failureLimiter({
  limit = 10,
  windowMs = 60_000,
  maxKeys = 5_000,
  now = Date.now,
}: { limit?: number; windowMs?: number; maxKeys?: number; now?: () => number } = {}): FailureLimiter {
  const buckets = new Map<string, { count: number; until: number }>();
  return {
    blocked(key) {
      const b = buckets.get(key);
      return !!b && now() <= b.until && b.count >= limit;
    },
    fail(key) {
      const t = now();
      if (buckets.size >= maxKeys)
        for (const [k, b] of buckets) if (t > b.until) buckets.delete(k);
      // Still full of live windows: drop the oldest, never grow without bound.
      if (buckets.size >= maxKeys) buckets.delete(buckets.keys().next().value!);
      let b = buckets.get(key);
      if (!b || t > b.until) {
        b = { count: 0, until: t + windowMs };
        buckets.set(key, b);
      }
      b.count++;
    },
  };
}

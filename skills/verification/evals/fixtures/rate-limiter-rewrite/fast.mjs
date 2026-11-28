/**
 * Optimised fixed-capacity ring-buffer sliding-window rate limiter.
 */
export function createFastLimiter({ windowMs, maxRequests }) {
  const ring = new Array(maxRequests).fill(0);
  let head = 0;
  let count = 0;

  return {
    allow(nowMs) {
      const cutoff = nowMs - windowMs;
      while (count > 0 && ring[head] < cutoff) {
        head = (head + 1) % maxRequests;
        count -= 1;
      }
      if (count >= maxRequests) {
        return false;
      }
      const tail = (head + count) % maxRequests;
      ring[tail] = nowMs;
      count += 1;
      return true;
    },
  };
}

/**
 * Exact reference sliding-window rate limiter.
 * Allows at most `maxRequests` accepted calls whose timestamps lie strictly
 * within `(nowMs - windowMs, nowMs]` (so an event at `nowMs - windowMs` has
 * expired and no longer counts).
 */
export function createLegacyLimiter({ windowMs, maxRequests }) {
  const accepted = [];
  return {
    allow(nowMs) {
      const cutoff = nowMs - windowMs;
      while (accepted.length > 0 && accepted[0] <= cutoff) {
        accepted.shift();
      }
      if (accepted.length >= maxRequests) {
        return false;
      }
      accepted.push(nowMs);
      return true;
    },
  };
}

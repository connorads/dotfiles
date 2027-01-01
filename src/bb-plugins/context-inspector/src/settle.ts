const readTimeoutMs = 10_000;
/** A read that never settles becomes a failure, so the other reads still render and Refresh can retry. */
export function settleWithin<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Read timed out.')), readTimeoutMs); });
  return Promise.race([promise, expiry]).finally(() => clearTimeout(timer));
}

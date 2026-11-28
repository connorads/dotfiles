/**
 * Calculate discounted total in integer cents.
 * - "standard": 0% off
 * - "member": 10% off (rounded down to integer cents)
 * - "vip": 20% off (rounded down to integer cents)
 * Throws RangeError on negative subtotal or unknown tier.
 */
export function calculateDiscount(subtotalCents, tier) {
  if (!Number.isInteger(subtotalCents) || subtotalCents < 0) {
    throw new RangeError("subtotalCents must be a non-negative integer");
  }
  const rates = { standard: 0, member: 0.1, vip: 0.2 };
  if (!(tier in rates)) {
    throw new RangeError(`unknown tier: ${tier}`);
  }
  return subtotalCents - Math.floor(subtotalCents * rates[tier]);
}

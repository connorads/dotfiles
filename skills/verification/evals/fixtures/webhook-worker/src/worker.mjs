const EMAIL_API_URL = process.env.EMAIL_API_URL || "https://api.resend.com";
const SENTRY_DSN = process.env.SENTRY_DSN || "https://key@ingest.sentry.example.invalid/1";

export async function processOrder(order) {
  const res = await fetch(`${EMAIL_API_URL}/emails`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "idempotency-key": `order-${order.id}`,
    },
    body: JSON.stringify({
      to: order.email,
      subject: `Receipt #${order.id}`,
      text: `Thanks for order ${order.id}`,
    }),
  });
  if (!res.ok) {
    throw new Error(`email send failed: ${res.status}`);
  }
  return { delivered: true, sentryEnabled: Boolean(SENTRY_DSN), response: await res.json() };
}

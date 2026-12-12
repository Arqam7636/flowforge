// Sends a signed FlowForge webhook. Usage:
//   FLOWFORGE_WEBHOOK_URL=… FLOWFORGE_WEBHOOK_SECRET=whsec_… node sign-webhook.mjs '{"customerId":42}'
import { createHmac, randomUUID } from 'node:crypto';

/** Returns the X-FlowForge-Signature header value for a raw body string. */
export function signWebhook(secret, rawBody, timestamp = Math.floor(Date.now() / 1000)) {
  const digest = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  return `t=${timestamp},v1=${digest}`;
}

export async function sendWebhook(url, secret, payload) {
  const body = JSON.stringify(payload); // sign exactly the bytes you send
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-flowforge-signature': signWebhook(secret, body),
      'idempotency-key': randomUUID(), // reuse the same key when you retry the same delivery
    },
    body,
  });
  return { status: res.status, body: await res.json() };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { FLOWFORGE_WEBHOOK_URL: url, FLOWFORGE_WEBHOOK_SECRET: secret } = process.env;
  if (!url || !secret) throw new Error('set FLOWFORGE_WEBHOOK_URL and FLOWFORGE_WEBHOOK_SECRET');
  console.log(await sendWebhook(url, secret, JSON.parse(process.argv[2] ?? '{}')));
}

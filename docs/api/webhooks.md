# Webhook triggers

Publishing a workflow whose trigger is **Webhook Trigger** creates an endpoint:

```
POST {PUBLIC_BASE_URL}/api/v1/hooks/{webhookId}
```

The publish response (and `POST …/webhooks/{id}/rotate-secret`) returns the signing secret
`whsec_…` **once**. FlowForge stores it encrypted (AES-256-GCM) and never shows it again; rotate it
if it is lost.

## Request requirements

| Requirement                  | Detail                                                                                   |
| ---------------------------- | ---------------------------------------------------------------------------------------- |
| `Content-Type`               | `application/json`; the body must be valid JSON (empty body = `{}`)                      |
| `X-FlowForge-Signature`      | `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`                        |
| Clock skew                   | `t` must be within **±300 s** of the server clock                                        |
| Body size                    | ≤ `EXECUTION_MAX_INPUT_BYTES` (default 256 KiB)                                          |
| `Idempotency-Key` (optional) | Your delivery id (≤ 190 chars). Retries with the same key never start a second execution |
| Rate limits                  | `RATE_LIMIT_WEBHOOK_PER_MINUTE` per endpoint (default 120), twice that per source IP     |

The signature covers the **exact bytes** of the body. Do not re-serialize JSON between signing and
sending.

## Responses

| Status | Meaning                                                                                                                                             |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `202`  | `{"executionId": "…", "duplicate": false}` — accepted; the execution runs asynchronously                                                            |
| `202`  | `{"executionId": "…", "duplicate": true}` — this delivery (same `Idempotency-Key`, or same signature) was already accepted; nothing new was started |
| `400`  | Body is not JSON                                                                                                                                    |
| `401`  | Authentication failed. The response deliberately does not say whether the signature, timestamp or header format was wrong                           |
| `404`  | Unknown or disabled endpoint, or the workflow is archived/no longer webhook-triggered                                                               |
| `413`  | Body too large                                                                                                                                      |
| `429`  | Rate limited (`Retry-After` header)                                                                                                                 |

Replay protection: without an `Idempotency-Key`, the delivery is identified by its signature. A
captured request replayed within the 300 s window therefore maps to the original execution, and
outside the window its timestamp is rejected.

Inside the workflow the request is available as `$trigger`:
`{"body": …, "headers": {"content-type", "user-agent", "idempotency-key"}, "query": {…}, "receivedAt": "…"}`.
No other request headers (cookies, authorization, signatures) are exposed to workflows.

## Signing examples

### bash + openssl

```bash
SECRET='whsec_…'
URL='http://localhost:8080/api/v1/hooks/<webhookId>'
BODY='{"customerId":42,"event":"order.created","tier":"premium"}'
TS=$(date +%s)
SIG=$(printf '%s.%s' "$TS" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" -hex | sed 's/^.* //')
curl -sS -X POST "$URL" \
  -H 'Content-Type: application/json' \
  -H "X-FlowForge-Signature: t=$TS,v1=$SIG" \
  -H "Idempotency-Key: $(uuidgen)" \
  --data-raw "$BODY"
```

### Node.js (18+)

[`docs/api/examples/sign-webhook.mjs`](examples/sign-webhook.mjs) — exercised by the API unit test suite
against the shared signature fixtures:

```js
import { createHmac } from 'node:crypto';

export function signWebhook(secret, rawBody, timestamp = Math.floor(Date.now() / 1000)) {
  const digest = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  return `t=${timestamp},v1=${digest}`;
}

const body = JSON.stringify({ customerId: 42 });
await fetch(url, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'x-flowforge-signature': signWebhook(secret, body),
  },
  body,
});
```

### Go

```go
package main

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"strconv"
	"time"
)

func sign(secret string, body []byte, ts int64) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(strconv.FormatInt(ts, 10) + "."))
	mac.Write(body)
	return fmt.Sprintf("t=%d,v1=%s", ts, hex.EncodeToString(mac.Sum(nil)))
}

func main() {
	body := []byte(`{"customerId":42}`)
	req, _ := http.NewRequest(http.MethodPost, "http://localhost:8080/api/v1/hooks/<webhookId>", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-FlowForge-Signature", sign("whsec_…", body, time.Now().Unix()))
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		panic(err)
	}
	fmt.Println(res.Status)
}
```

The Go and bash snippets implement the same construction as the fixture file
`tests/fixtures/crypto/aes-gcm.json` (`webhookSignatures`).

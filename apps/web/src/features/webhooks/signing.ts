/** Example sender code shown next to each endpoint; mirrors docs/security/credential-encryption.md. */
export function signingExample(url: string): string {
  return [
    '# Sign the raw body: HMAC-SHA256(secret, "<unix seconds>.<body>")',
    `BODY='{"type":"order","id":42}'`,
    'TS=$(date +%s)',
    'SIG=$(printf "%s.%s" "$TS" "$BODY" | openssl dgst -sha256 -hmac "$FLOWFORGE_WEBHOOK_SECRET" -hex | sed "s/^.* //")',
    `curl -X POST '${url}' \\`,
    "  -H 'Content-Type: application/json' \\",
    '  -H "X-FlowForge-Signature: t=$TS,v1=$SIG" \\',
    '  -H "Idempotency-Key: order-42" \\',
    '  --data "$BODY"',
  ].join('\n');
}

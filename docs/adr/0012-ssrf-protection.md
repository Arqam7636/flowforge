# ADR-0012: SSRF protection at dial time

## Decision

The HTTP Request node uses a dedicated client whose dialer resolves the hostname, validates
**every** resolved IP against a deny policy (loopback, private, CGNAT, link-local incl. cloud
metadata, multicast, unspecified, reserved, IPv4-mapped/NAT64 forms) and connects to the
validated IP while keeping the original hostname for TLS SNI and certificate verification.
Redirects are disabled; schemes are limited to http/https; URLs with userinfo are rejected;
DNS/connect/TLS/header/overall timeouts and a response size cap apply. Operators can allow
exact hostnames (e.g. an internal service) via `ENGINE_HTTP_ALLOWED_HOSTS`.

## Alternatives considered

String-based URL validation (bypassable via DNS rebinding and alternate IP encodings); egress
proxy only (good defense in depth, documented as recommended).

## Known limitations

Allow-listed hostnames bypass private-range checks by design. Network-level egress controls
remain recommended (`docs/security/threat-model.md`).

# Security policy

## Reporting a vulnerability

Please **do not** open public issues for security problems. Use GitHub's private vulnerability
reporting ("Security" tab → "Report a vulnerability") on this repository. Include affected
version/commit, reproduction steps and impact. You will get an acknowledgement within 5 business
days. Please allow up to 90 days for a fix before public disclosure; we will credit you unless you
prefer otherwise.

## Supported versions

Only the latest release receives security fixes during the 1.x series.

## Scope notes

- FlowForge executes **no user-supplied code**; reports of expression-language escapes are in scope
  and highly valued.
- SSRF bypasses of the HTTP Request node, cross-workspace access, credential disclosure and
  webhook signature bypasses are in scope.
- Issues requiring a misconfigured production deployment that the startup validation would have
  rejected are out of scope; issues where the validation _fails_ to reject unsafe settings are in
  scope.

## Security documentation

[Threat model](docs/security/threat-model.md) · [Credential encryption](docs/security/credential-encryption.md) ·
[Vulnerability policy](docs/security/vulnerability-policy.md)

FlowForge has **not** been formally audited by a third party.

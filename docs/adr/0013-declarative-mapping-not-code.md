# ADR-0013: Declarative mapping instead of arbitrary code execution

## Decision

Data mapping uses a small declarative language: `{{ reference ?? default }}` templates over
`$trigger`, ancestor `$nodes.<id>.output` and `$vars`, plus a closed set of `$`-operations
(string, numeric, coalesce, literal). It is parsed into a tree and evaluated by a bounded
resolver (depth ≤ 16, output size capped). No `eval`, sandboxes, template engines or plugins.

## Alternatives considered

JavaScript in a sandbox (vm2-style sandboxes have a long history of escapes; isolates add heavy
operational and security burden); JSONata/JMESPath (expressive, but larger attack and
behaviour surface to keep identical in two languages).

## Consequences

References are statically checked at publish time (unknown or non-ancestor nodes are rejected).

## Known limitations

Users cannot express loops or arbitrary logic; that is intentional for v1.

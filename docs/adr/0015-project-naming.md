# ADR-0015: Project naming and potential conflicts

## Decision

"FlowForge" is a **provisional** working name. It has not been checked for trademark clearance
and other software projects with the same or similar names may exist. Before any public
release, the maintainer must search trademark databases and package registries and rename if
necessary. Identifiers that would be costly to change later (Go module path
`flowforge/services/engine`, package scope `@flowforge/*`, cookie names, header names
`X-FlowForge-Signature`) are concentrated in a few places to keep a rename mechanical.

## Consequences

No public domain is implied: example schema ids use the reserved `.invalid` TLD.

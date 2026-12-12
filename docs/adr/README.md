# Architecture decision records

| ADR                                                     | Title                                                                   | Status                      |
| ------------------------------------------------------- | ----------------------------------------------------------------------- | --------------------------- |
| [0001](0001-node-control-plane-go-execution-plane.md)   | Node.js control plane and Go execution plane                            | Accepted                    |
| [0002](0002-postgresql-source-of-truth.md)              | PostgreSQL as the authoritative state store and single migration system | Accepted                    |
| [0003](0003-redis-streams-transport.md)                 | Redis Streams as the asynchronous transport                             | Accepted                    |
| [0004](0004-transactional-outbox-and-reconciliation.md) | Transactional outbox and state-based reconciliation                     | Accepted                    |
| [0005](0005-dag-execution-model.md)                     | DAG execution model with explicit edge resolution                       | Accepted                    |
| [0006](0006-at-least-once-delivery.md)                  | At-least-once delivery semantics                                        | Accepted                    |
| [0007](0007-task-leases-and-fencing.md)                 | Task leases and fencing tokens                                          | Accepted                    |
| [0008](0008-immutable-workflow-versions.md)             | Immutable workflow versions                                             | Accepted                    |
| [0009](0009-rest-and-server-sent-events.md)             | REST and Server-Sent Events                                             | Accepted                    |
| [0010](0010-authentication-and-tenant-isolation.md)     | Server-side sessions and workspace tenant isolation                     | Accepted                    |
| [0011](0011-credential-encryption.md)                   | Credential encryption with AES-256-GCM and bound associated data        | Accepted                    |
| [0012](0012-ssrf-protection.md)                         | SSRF protection at dial time                                            | Accepted                    |
| [0013](0013-declarative-mapping-not-code.md)            | Declarative mapping instead of arbitrary code execution                 | Accepted                    |
| [0014](0014-single-host-deployment-baseline.md)         | Single-host Docker Compose deployment baseline                          | Accepted                    |
| [0015](0015-project-naming.md)                          | Project naming and potential conflicts                                  | Accepted (provisional name) |
| [0016](0016-toolchain-versions.md)                      | Toolchain and dependency version policy                                 | Accepted                    |

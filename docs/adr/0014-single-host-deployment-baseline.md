# ADR-0014: Single-host Docker Compose deployment baseline

## Decision

The reference production deployment is Docker Compose on one Linux host behind Caddy (automatic
HTTPS), with optional external managed PostgreSQL/Redis. Kubernetes manifests are not provided
in v1.

## Consequences

Simple to operate and to reason about; backups, upgrades and rollbacks are documented for this
topology.

## Known limitations

Not highly available: host loss means downtime until restore. Workers can scale on the host;
orchestrators can run as multiple replicas safely, but they share the host's failure domain.

# ADR-0008: Immutable workflow versions

## Context

Editing a workflow while executions run must not change what those executions do, and history
must be explainable later.

## Decision

A mutable draft (`workflow_drafts`, optimistic concurrency on `revision`) is published into an
immutable `workflow_versions` row (validated, canonical-JSON SHA-256 hash, trigger-protected
against UPDATE). Executions reference a version id. Restoring an old version copies it into the
draft. Presentation (node positions) is stored separately and never influences execution.

## Alternatives considered

Mutating the workflow in place (breaks reproducibility); copy-on-execute snapshots (duplicates
data per execution).

## Consequences

The execution detail page always renders the exact graph that ran.

## Known limitations

Versions are never garbage-collected while executions reference them.

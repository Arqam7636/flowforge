# Performance and benchmarks

All numbers on this page were measured on 2026-12-12 with the commands below. Raw outputs are in
[`docs/verification/evidence/load/`](../verification/evidence/load/) (k6 summaries `*.json`,
engine-side outcomes `*.engine.txt`, container resource samples `*.stats.csv`). They describe one
developer laptop running everything in Docker Desktop, so treat them as a **baseline for this
reference environment**, not as capacity guarantees.

## Reference environment

| Item           | Value                                                                                                                                                                                           |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host           | Apple M3 Pro (12 CPU cores), macOS, Docker Desktop 27.4.0 (Linux VM: 12 vCPUs, 7.65 GiB)                                                                                                        |
| Topology       | `compose.yaml` + `tests/load/compose.load.yaml`: 1 API, 1 orchestrator, N workers, PostgreSQL 18.7 (`max_connections=200`, `shared_buffers=256MB`), Redis 8.6.10 (AOF everysec), Caddy in front |
| Runtimes       | Node.js 24.24.0, Go 1.27.5                                                                                                                                                                      |
| Load generator | k6 2.4.0 (`grafana/k6:2.4.0`) inside the compose network, calling Caddy like a browser                                                                                                          |
| Rate limits    | API abuse-protection limits raised by `compose.load.yaml`; the limits themselves are tested separately                                                                                          |
| Workloads      | deterministic local fixture service; no third-party network latency                                                                                                                             |

Each tenant has a running-execution limit (20 by default). The load test raises its own
workspace's limit to 500 through the public API, so the run measures the engine rather than the
quota.

## How to reproduce

```bash
make up
bash tests/load/benchmark-suite.sh       # whole suite, ~20 min (writes tests/load/results/)
RATE=25 DURATION=5m WORKERS=1 bash tests/load/run.sh create   # a single scenario
```

For every scenario `run.sh` records three things:

- the k6 summary: API latency, errors and throughput;
- from PostgreSQL, end-to-end latency for every execution created during the run
  (`finished_at - created_at`) and the final status counts;
- how long the backlog took to drain after load stopped. A negative value means everything had
  already finished when load stopped.

## Results

### Execution creation, the target workload (25 per second for 5 minutes)

Each run is the simple workflow: trigger → transform → log, on 1 worker with 16 slots.

| Metric                                      | Target        | Measured                                                                                                                         |
| ------------------------------------------- | ------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Executions accepted                         | 7,500 at 25/s | **7,501 / 7,501** (202), 25.0 req/s                                                                                              |
| Unexpected HTTP errors                      | < 1 %         | **0 %**                                                                                                                          |
| Creation latency (API, `POST …/executions`) | p95 < 300 ms  | p50 4.9 ms · **p95 6.9 ms** · p99 10.3 ms · max 48.2 ms                                                                          |
| Terminal state after load drains            | all correct   | **7,502 SUCCEEDED**, 0 failed, 0 still active (includes 1 setup run)                                                             |
| End-to-end, created → finished              | —             | p50 12 ms · p95 16 ms · p99 22 ms · max 111 ms                                                                                   |
| Peak container usage (5 s samples)          | bounded       | API 21 % of 1 core / 231 MiB · PostgreSQL 25 % / 157 MiB · orchestrator 10 % / 18 MiB · worker 7 % / 18 MiB · Redis 4 % / 20 MiB |

### Other scenarios (1 minute each)

| Scenario                             | Rate      | Requests      | Errors | API latency p50 / p95 / p99 | Executions      | End-to-end p50 / p95 / p99 |
| ------------------------------------ | --------- | ------------- | ------ | --------------------------- | --------------- | -------------------------- |
| `list` (20 VUs listing workflows)    | 172 req/s | 10,341 checks | 0 %    | 13.9 / 25.8 / 30.9 ms       | —               | —                          |
| `webhook` (signed HMAC ingress)      | 25/s      | 1,501         | 0 %    | 4.8 / 6.9 / 10.5 ms         | 1,501 SUCCEEDED | 10 / 13 / 17 ms            |
| `branching` (condition + merge)      | 25/s      | 1,501         | 0 %    | 4.5 / 6.3 / 8.5 ms          | 1,501 SUCCEEDED | 14 / 19 / 26 ms            |
| `parallel` (3 parallel HTTP + merge) | 25/s      | 1,501         | 0 %    | 4.5 / 6.4 / 10.6 ms         | 1,501 SUCCEEDED | 14 / 19 / 26 ms            |
| `create` stress, 2 workers           | 100/s     | 6,001         | 0 %    | 3.0 / 6.4 / 19.9 ms         | 6,001 SUCCEEDED | 8 / 17 / 53 ms             |

The first `list` and `webhook` runs (evidence files `list-…T143311Z` and `webhook-…T143413Z`)
failed almost entirely because of **test-harness bugs**, not the system:

- the `list` request did not send the session cookie;
- the webhook request used the public `localhost` URL, which isn't reachable from inside the k6
  container.

Both scripts were fixed and re-run (`…T180122Z`, `…T180224Z`). The failed attempts are kept for
transparency.

### Worker horizontal scaling

This scenario is deliberately bound by worker capacity. Each execution makes three parallel
200 ms HTTP calls. Load is 40 executions/s for 1 minute, which needs about 24 node slots busy at
all times. Each worker is limited to 8 slots (`WORKER_CONCURRENCY=8`).

| Workers (slots) | Accepted | All succeeded | End-to-end p50 / p95 / max  | Backlog drained after load stopped |
| --------------- | -------- | ------------- | --------------------------- | ---------------------------------- |
| 1 (8)           | 2,401    | yes           | 91.9 s / 140.0 s / 143.7 s  | 130.9 s                            |
| 2 (16)          | 2,401    | yes           | 19.2 s / 54.7 s / 56.8 s    | 33.4 s                             |
| 4 (32)          | 2,401    | yes           | **0.21 s / 0.57 s / 1.6 s** | none — kept up                     |

Theoretical capacity is slots ÷ 0.2 s ÷ 3 nodes:

- 1 worker: ≈ 13 executions/s, against 40/s offered;
- 2 workers: ≈ 27/s;
- 4 workers: ≈ 53/s, which is enough.

The measurements follow this model. Below capacity, work queues durably in PostgreSQL, API
latency is unaffected (p95 ≈ 7 ms in all three runs), and every accepted execution still
completes. At 4 workers the backlog disappears. This shows that adding worker replicas scales
the execution plane when the workload is parallelisable, and that saturation degrades latency
without losing work.

### Go micro-benchmarks

`go test -run '^$' -bench . -benchmem ./internal/workflow ./internal/expr`, Apple M3 Pro
([raw output](../verification/evidence/go-bench-2026-12-12.txt)):

| Benchmark                                                    | ns/op   | B/op      | allocs/op |
| ------------------------------------------------------------ | ------- | --------- | --------- |
| Validate, 11-node workflow                                   | 64,769  | 83,786    | 1,472     |
| Validate, 51-node workflow                                   | 360,870 | 508,185   | 7,304     |
| Validate, 99-node workflow (near the 100-node default limit) | 793,697 | 1,150,618 | 14,363    |
| Evaluate template string                                     | 478     | 840       | 17        |
| Evaluate typed reference                                     | 253     | 368       | 7         |
| Evaluate transform with `$round`/`$mul`/`$upper`/`$coalesce` | 943     | 1,440     | 26        |

Validation scales roughly linearly with graph size and stays below 1 ms at the default size
limit. It runs once per publish (API) and once per execution start (engine).

## Bottlenecks and observations

1. **Worker slots** are the first limit for I/O-heavy workflows, as the scaling table shows. Scale
   workers horizontally, or raise `WORKER_CONCURRENCY` when downstream services can take it.
2. **Per-execution and per-tenant serialization is deliberate.** The orchestrator locks the
   execution row for each transition. Execution starts also take a global advisory lock to
   enforce `ENGINE_GLOBAL_MAX_RUNNING_EXECUTIONS`. At 100 starts/s this caused no measurable
   delay (end-to-end p50 8 ms). It is the expected ceiling for very large single-database
   deployments.
3. **PostgreSQL CPU** (25 % at 25/s) grows with transition volume. Each simple execution performs
   on the order of ten short transactions. Partitioning `execution_events` and `node_attempts`,
   and moving history to cheaper storage, are the documented next steps.
4. These runs did not measure sustained multi-hour load, multi-host deployments, or real network
   latency to third-party APIs.

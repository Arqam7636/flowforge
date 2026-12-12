# Example workflows

Importable `flowforge.workflow` documents (Workflows → Import, or `POST /api/v1/workspaces/{id}/workflows/import`).
All of them call the deterministic fixture service (`http://fixtures:8085`, `cmd/fixtures` in the engine)
so they run without external credentials in the standard local environment.

| File                                  | Demonstrates                                                            |
| ------------------------------------- | ----------------------------------------------------------------------- |
| `01-customer-webhook-processing.json` | Webhook Trigger → Transform → Condition → HTTP Request → Log            |
| `02-parallel-api-aggregation.json`    | Manual Trigger → three parallel HTTP requests → Merge → Transform       |
| `03-scheduled-health-check.json`      | Schedule Trigger → HTTP Request → Condition → Email Notification or Log |
| `04-failure-and-recovery.json`        | Retries with backoff against a deterministic transient failure          |
| `05-durable-timer.json`               | Manual Trigger → Delay (durable) → Log                                  |

The development seed (`FLOWFORGE_SEED_DEMO=true`) imports and publishes all of them into the
"Acme Demo" workspace. In the public demo profile, workflows containing webhook triggers or email
notifications are imported but left unpublished.

`apps/api/test/unit/examples.test.ts` validates every file with the authoritative workflow validator.

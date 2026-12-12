#!/usr/bin/env python3
"""Generates provisioned Grafana dashboards (infrastructure/grafana/dashboards/*.json).

Dashboards are generated so that panels stay consistent and reference only metrics that the
services actually export (apps/api/src/observability/metrics.service.ts and
services/engine/internal/observability/metrics.go). Re-run after changing metrics.
"""
import json, pathlib

OUT = pathlib.Path(__file__).resolve().parent.parent / "infrastructure" / "grafana" / "dashboards"
DS = {"type": "prometheus", "uid": "prometheus"}

def panel(pid, title, exprs, x, y, w=12, h=8, unit="short", kind="timeseries", desc=""):
    return {
        "id": pid, "type": kind, "title": title, "description": desc, "datasource": DS,
        "gridPos": {"x": x, "y": y, "w": w, "h": h},
        "fieldConfig": {"defaults": {"unit": unit}, "overrides": []},
        "options": {"legend": {"displayMode": "list", "placement": "bottom"}} if kind == "timeseries" else {"reduceOptions": {"calcs": ["lastNotNull"]}},
        "targets": [{"refId": chr(65 + i), "expr": e, "legendFormat": l, "datasource": DS} for i, (e, l) in enumerate(exprs)],
    }

def dashboard(uid, title, panels):
    rows = []
    for i, (t, exprs, unit, kind, desc) in enumerate(panels):
        rows.append(panel(i + 1, t, exprs, (i % 2) * 12, (i // 2) * 8, unit=unit, kind=kind, desc=desc))
    return {"uid": uid, "title": title, "tags": ["flowforge"], "timezone": "utc", "schemaVersion": 41,
            "refresh": "10s", "time": {"from": "now-1h", "to": "now"}, "panels": rows, "editable": False}

P = lambda t, exprs, unit="short", kind="timeseries", desc="": (t, exprs, unit, kind, desc)
DASHBOARDS = {
    "api-health": dashboard("ff-api", "FlowForge / API health", [
        P("Request rate by status class", [("sum by (status_class) (rate(flowforge_api_http_requests_total[5m]))", "{{status_class}}")], "reqps"),
        P("Error ratio (5xx)", [("sum(rate(flowforge_api_http_requests_total{status_class=\"5xx\"}[5m])) / clamp_min(sum(rate(flowforge_api_http_requests_total[5m])), 1e-9)", "5xx ratio")], "percentunit"),
        P("Latency p50 / p95 / p99", [(f"histogram_quantile({q}, sum by (le) (rate(flowforge_api_http_request_duration_seconds_bucket[5m])))", f"p{int(q*100)}") for q in (0.5, 0.95, 0.99)], "s"),
        P("Slowest routes (p95)", [("topk(5, histogram_quantile(0.95, sum by (le, route) (rate(flowforge_api_http_request_duration_seconds_bucket[5m]))))", "{{route}}")], "s"),
        P("Executions created", [("sum by (trigger) (rate(flowforge_api_executions_created_total[5m]))", "{{trigger}}")], "ops"),
        P("Webhook deliveries", [("sum by (outcome) (rate(flowforge_api_webhook_deliveries_total[5m]))", "{{outcome}}")], "ops"),
        P("Auth failures", [("sum by (reason) (rate(flowforge_api_auth_failures_total[5m]))", "{{reason}}")], "ops"),
        P("Open SSE connections", [("sum(flowforge_api_sse_connections)", "connections")]),
    ]),
    "engine-health": dashboard("ff-engine", "FlowForge / Execution engine health", [
        P("Active executions by status", [("sum by (status) (flowforge_executions_active)", "{{status}}")]),
        P("Finished executions", [("sum by (status) (rate(flowforge_executions_finished_total[5m]))", "{{status}}")], "ops"),
        P("Execution duration p50 / p95", [(f"histogram_quantile({q}, sum by (le) (rate(flowforge_execution_duration_seconds_bucket[5m])))", f"p{int(q*100)}") for q in (0.5, 0.95)], "s"),
        P("Outbox backlog / oldest age", [("max(flowforge_outbox_backlog)", "backlog"), ("max(flowforge_outbox_oldest_unpublished_age_seconds)", "oldest age (s)")]),
        P("Outbox publish rate / failures", [("sum(rate(flowforge_outbox_published_total[5m]))", "published"), ("sum(rate(flowforge_outbox_publish_failures_total[5m]))", "failures")], "ops"),
        P("Scheduler lag", [("max(flowforge_scheduler_lag_seconds)", "lag")], "s"),
        P("Schedule fires", [("sum by (outcome) (rate(flowforge_schedule_fires_total[15m]))", "{{outcome}}")], "ops"),
        P("Reconciler actions", [("sum by (action) (rate(flowforge_reconciler_actions_total[5m]))", "{{action}}")], "ops", desc="Non-zero values mean work was recovered from lost messages or crashed processes."),
    ]),
    "worker-throughput": dashboard("ff-workers", "FlowForge / Worker throughput", [
        P("Node attempts by result", [("sum by (result) (rate(flowforge_node_attempts_total[5m]))", "{{result}}")], "ops"),
        P("Node attempts by type", [("sum by (node_type) (rate(flowforge_node_attempts_total[5m]))", "{{node_type}}")], "ops"),
        P("Node duration p95 by type", [("histogram_quantile(0.95, sum by (le, node_type) (rate(flowforge_node_duration_seconds_bucket[5m])))", "{{node_type}}")], "s"),
        P("Worker utilisation", [("sum(flowforge_worker_active_tasks) / clamp_min(sum(flowforge_worker_slots), 1)", "busy slots")], "percentunit"),
        P("Active tasks per worker", [("flowforge_worker_active_tasks", "{{instance}}")]),
        P("Workers up", [("count(up{job=\"worker\"} == 1)", "workers")], kind="stat"),
    ]),
    "queue-health": dashboard("ff-queues", "FlowForge / Queue health", [
        P("Stream length", [("max by (stream) (flowforge_queue_length)", "{{stream}}")]),
        P("Pending (unacked) messages", [("max by (stream) (flowforge_queue_pending_messages)", "{{stream}}")]),
        P("Durable READY backlog", [("max(flowforge_ready_tasks)", "ready nodes")]),
        P("Oldest READY task age", [("max(flowforge_oldest_ready_task_age_seconds)", "age")], "s"),
        P("Messages handled", [("sum by (type, outcome) (rate(flowforge_messages_handled_total[5m]))", "{{type}} {{outcome}}")], "ops"),
        P("Dead letters", [("sum by (stream, reason) (increase(flowforge_dead_letters_total[1h]))", "{{stream}} {{reason}}")]),
    ]),
    "retries": dashboard("ff-retries", "FlowForge / Retry & recovery activity", [
        P("Retries scheduled by node type", [("sum by (node_type) (rate(flowforge_node_retries_total[5m]))", "{{node_type}}")], "ops"),
        P("Lease recoveries by outcome", [("sum by (outcome) (increase(flowforge_lease_recoveries_total[15m]))", "{{outcome}}")]),
        P("Stale results discarded (fencing)", [("sum(increase(flowforge_stale_results_discarded_total[15m]))", "discarded")]),
        P("Failed / outcome-unknown attempts", [("sum by (result) (rate(flowforge_node_attempts_total{result=~\"FAILED|TIMED_OUT|OUTCOME_UNKNOWN\"}[5m]))", "{{result}}")], "ops"),
    ]),
    "resources": dashboard("ff-resources", "FlowForge / Database & resources", [
        P("API DB pool", [("sum by (state) (flowforge_api_db_pool_connections)", "{{state}}")]),
        P("Engine DB pool", [("sum by (job) (flowforge_db_pool_acquired_connections)", "{{job}} acquired"), ("sum by (job) (flowforge_db_pool_idle_connections)", "{{job}} idle")]),
        P("Process CPU", [("sum by (job) (rate(process_cpu_seconds_total[5m]))", "{{job}}")], "percentunit"),
        P("Process resident memory", [("sum by (job) (process_resident_memory_bytes)", "{{job}}")], "bytes"),
        P("Go goroutines (engine)", [("sum by (job) (go_goroutines)", "{{job}}")]),
        P("Retention deletions", [("sum by (table) (increase(flowforge_retention_deleted_total[1h]))", "{{table}}")]),
    ]),
}

OUT.mkdir(parents=True, exist_ok=True)
for name, d in DASHBOARDS.items():
    (OUT / f"{name}.json").write_text(json.dumps(d, indent=2) + "\n")
print(f"wrote {len(DASHBOARDS)} dashboards")

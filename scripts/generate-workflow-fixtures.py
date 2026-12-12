#!/usr/bin/env python3
"""Generates tests/fixtures/workflows/{valid,invalid}.json.

The fixtures are the cross-language contract between the TypeScript validator
(packages/workflow-schema) and the Go validator (services/engine/internal/workflow).
Edit this script, re-run it, and commit the regenerated JSON.
"""
import json, pathlib, copy

OUT = pathlib.Path(__file__).resolve().parent.parent / "tests" / "fixtures" / "workflows"

def n(id, type, config=None, **extra):
    node = {"id": id, "type": type, "typeVersion": 1, "config": config if config is not None else {}}
    node.update(extra)
    return node

def e(id, source, target, sh="out", th="in"):
    return {"id": id, "source": source, "target": target, "sourceHandle": sh, "targetHandle": th}

def wf(nodes, edges, **settings):
    d = {"schemaVersion": 1, "nodes": nodes, "edges": edges}
    if settings:
        d["settings"] = settings
    return d

LOG = lambda id, msg="hello": n(id, "log", {"message": msg})
MT = n("trigger", "manual_trigger")
HTTP = lambda id, url="http://fixtures:8085/customers/42", **kw: n(id, "http_request", {"method": "GET", "url": url}, **kw)

valid = [
    ("minimal trigger only", wf([MT], [])),
    ("sequential manual -> log", wf([MT, LOG("log")], [e("e1", "trigger", "log")])),
    ("http with retry, timeout and references", wf(
        [MT, HTTP("fetch", url="http://fixtures:8085/customers/{{ $trigger.body.customerId }}",
                  retryPolicy={"maxAttempts": 3, "initialDelayMs": 500, "maxDelayMs": 5000, "backoffMultiplier": 2, "jitter": "full"},
                  timeoutMs=10000),
         LOG("log", "email={{ $nodes.fetch.output.body.email ?? \"unknown\" }}")],
        [e("e1", "trigger", "fetch"), e("e2", "fetch", "log")],
        timeoutMs=60000, variables={"environment": "dev"})),
    ("condition with both branches merging", wf(
        [MT,
         n("check", "condition", {"condition": {"left": "{{ $trigger.body.amount }}", "op": "gt", "right": 100}}),
         LOG("big"), LOG("small"), n("join", "merge"),
         n("shape", "transform", {"output": {"merged": "{{ $nodes.join.output.branches }}", "upper": {"$upper": "{{ $trigger.body.name ?? \"x\" }}"}}})],
        [e("e1", "trigger", "check"), e("e2", "check", "big", "true"), e("e3", "check", "small", "false"),
         e("e4", "big", "join"), e("e5", "small", "join"), e("e6", "join", "shape")])),
    ("parallel fan-out and merge", wf(
        [MT, HTTP("a", "http://fixtures:8085/a"), HTTP("b", "http://fixtures:8085/b"), HTTP("c", "http://fixtures:8085/c"), n("join", "merge")],
        [e("e1", "trigger", "a"), e("e2", "trigger", "b"), e("e3", "trigger", "c"),
         e("e4", "a", "join"), e("e5", "b", "join"), e("e6", "c", "join")], maxParallelNodes=3)),
    ("schedule trigger with timezone", wf(
        [n("trigger", "schedule_trigger", {"cron": "*/15 9-17 * * 1-5", "timezone": "Europe/Berlin", "missedRunPolicy": "skip"}), LOG("log")],
        [e("e1", "trigger", "log")])),
    ("webhook trigger with condition, only true branch connected", wf(
        [n("hook", "webhook_trigger"),
         n("check", "condition", {"condition": {"all": [{"left": "{{ $trigger.body.type }}", "op": "eq", "right": "order"}, {"not": {"left": "{{ $trigger.body.test ?? false }}", "op": "eq", "right": True}}]}}),
         LOG("log", "order {{ $trigger.body.id }}")],
        [e("e1", "hook", "check"), e("e2", "check", "log", "true")])),
    ("delay then log", wf([MT, n("wait", "delay", {"durationMs": 5000}), LOG("log")],
                          [e("e1", "trigger", "wait"), e("e2", "wait", "log")])),
    ("email notification", wf(
        [MT, n("mail", "email_notification", {"to": ["{{ $trigger.body.email }}"], "subject": "Hello", "text": "Hi {{ $trigger.body.name ?? \"there\" }}"},
               retryPolicy={"maxAttempts": 2})],
        [e("e1", "trigger", "mail")])),
    ("transform with operations and literal", wf(
        [MT, n("t", "transform", {"output": {"total": {"$round": [{"$mul": ["{{ $trigger.body.price }}", 1.2]}, 2]},
                                              "name": {"$trim": {"$concat": ["{{ $trigger.body.first ?? \"\" }}", " ", "{{ $trigger.body.last ?? \"\" }}"]}},
                                              "raw": {"$literal": {"$not": "evaluated", "tpl": "{{ kept }}"}},
                                              "first": {"$coalesce": ["{{ $trigger.body.nick }}", "anonymous"]},
                                              "count": {"$length": "{{ $trigger.body.items ?? [] }}"}}})],
        [e("e1", "trigger", "t")])),
    ("references through bracket segments", wf(
        [MT, HTTP("list"), LOG("log", "{{ $nodes.list.output.body.items[0][\"display-name\"] ?? \"none\" }}")],
        [e("e1", "trigger", "list"), e("e2", "list", "log")])),
    ("http api key credential placement", wf(
        [MT, n("call", "http_request", {"method": "POST", "url": "https://api.example.com/v1/items", "body": {"id": "{{ $trigger.body.id }}"},
                                         "credentialId": "0193e5d4-8b1a-7c2e-9f00-0123456789ab", "credentialPlacement": {"in": "header", "name": "X-Api-Key"},
                                         "idempotent": False, "sendIdempotencyKey": True})],
        [e("e1", "trigger", "call")])),
]

base = wf([MT, LOG("log")], [e("e1", "trigger", "log")])
def mutate(fn):
    d = copy.deepcopy(base); fn(d); return d

invalid = [
    ("wrong schema version", mutate(lambda d: d.update(schemaVersion=2)), ["SCHEMA_VIOLATION"]),
    ("unknown top-level property", mutate(lambda d: d.update(name="x")), ["SCHEMA_VIOLATION"]),
    ("node id with uppercase", mutate(lambda d: d["nodes"][1].update(id="Log")), ["SCHEMA_VIOLATION"]),
    ("missing nodes array", {"schemaVersion": 1, "edges": []}, ["SCHEMA_VIOLATION"]),
    ("no trigger", wf([LOG("log")], []), ["MISSING_TRIGGER"]),
    ("empty workflow", wf([], []), ["MISSING_TRIGGER"]),
    ("two triggers", wf([MT, n("hook", "webhook_trigger"), LOG("log")], [e("e1", "trigger", "log")]), ["MULTIPLE_TRIGGERS"]),
    ("duplicate node id", wf([MT, LOG("log"), LOG("log")], [e("e1", "trigger", "log")]), ["DUPLICATE_NODE_ID"]),
    ("duplicate edge id", wf([MT, LOG("a"), n("j", "merge")], [e("e1", "trigger", "a"), e("e2", "trigger", "j"), e("e3", "a", "j"), e("e3", "a", "j")]), ["DUPLICATE_EDGE_ID"]),
    ("duplicate edge", wf([MT, LOG("a"), n("j", "merge")], [e("e1", "trigger", "a"), e("e2", "trigger", "j"), e("e3", "a", "j"), e("e4", "a", "j")]), ["DUPLICATE_EDGE"]),
    ("unknown node type", mutate(lambda d: d["nodes"][1].update(type="run_javascript")), ["UNKNOWN_NODE_TYPE"]),
    ("unsupported node version", mutate(lambda d: d["nodes"][1].update(typeVersion=2)), ["UNSUPPORTED_NODE_VERSION"]),
    ("missing required config", mutate(lambda d: d["nodes"][1].update(config={})), ["INVALID_NODE_CONFIG"]),
    ("invalid http method", wf([MT, n("h", "http_request", {"method": "TRACE", "url": "http://x"})], [e("e1", "trigger", "h")]), ["INVALID_NODE_CONFIG"]),
    ("unknown config property", mutate(lambda d: d["nodes"][1]["config"].update(script="process.exit()")), ["INVALID_NODE_CONFIG"]),
    ("edge to unknown node", mutate(lambda d: d["edges"].append(e("e2", "log", "ghost"))), ["EDGE_UNKNOWN_NODE"]),
    ("invalid source handle", mutate(lambda d: d["edges"][0].update(sourceHandle="true")), ["INVALID_SOURCE_HANDLE"]),
    ("invalid target handle", mutate(lambda d: d["edges"][0].update(targetHandle="other")), ["INVALID_TARGET_HANDLE"]),
    ("self loop", wf([MT, LOG("a")], [e("e1", "trigger", "a"), e("e2", "a", "a")]), ["SELF_LOOP"]),
    ("cycle", wf([MT, n("j", "merge"), LOG("a"), LOG("b")],
                 [e("e1", "trigger", "j"), e("e2", "j", "a"), e("e3", "a", "b"), e("e4", "b", "j")]), ["CYCLE"]),
    ("edge into trigger", wf([MT, LOG("a")], [e("e1", "trigger", "a"), e("e2", "a", "trigger")]), ["TRIGGER_HAS_INCOMING"]),
    ("unreachable node", wf([MT, LOG("a"), LOG("orphan")], [e("e1", "trigger", "a")]), ["UNREACHABLE_NODE"]),
    ("non-merge node with two inputs", wf([MT, LOG("a"), LOG("b"), LOG("c")],
                                          [e("e1", "trigger", "a"), e("e2", "trigger", "b"), e("e3", "a", "c"), e("e4", "b", "c")]), ["MULTIPLE_INCOMING"]),
    ("merge with one input", wf([MT, n("j", "merge")], [e("e1", "trigger", "j")]), ["MERGE_TOO_FEW_INPUTS"]),
    ("reference to non-ancestor", wf([MT, LOG("a", "{{ $nodes.b.output }}"), LOG("b")],
                                     [e("e1", "trigger", "a"), e("e2", "trigger", "b")]), ["REFERENCE_NOT_ANCESTOR"]),
    ("reference to unknown node", wf([MT, LOG("a", "{{ $nodes.ghost.output }}")], [e("e1", "trigger", "a")]), ["INVALID_REFERENCE"]),
    ("reference to itself", wf([MT, LOG("a", "{{ $nodes.a.output }}")], [e("e1", "trigger", "a")]), ["REFERENCE_NOT_ANCESTOR"]),
    ("unterminated template", wf([MT, LOG("a", "hello {{ $trigger.body.x")], [e("e1", "trigger", "a")]), ["INVALID_EXPRESSION"]),
    ("invalid reference root", wf([MT, LOG("a", "{{ $env.SECRET }}")], [e("e1", "trigger", "a")]), ["INVALID_EXPRESSION"]),
    ("javascript in template", wf([MT, LOG("a", "{{ process.exit(1) }}")], [e("e1", "trigger", "a")]), ["INVALID_EXPRESSION"]),
    ("unknown operation", wf([MT, n("t", "transform", {"output": {"$eval": "1+1"}})], [e("e1", "trigger", "t")]), ["INVALID_EXPRESSION"]),
    ("invalid default literal", wf([MT, LOG("a", "{{ $trigger.body.x ?? undefined }}")], [e("e1", "trigger", "a")]), ["INVALID_EXPRESSION"]),
    ("expression too deep", wf([MT, n("t", "transform", {"output": json.loads("{\"a\":" * 20 + "1" + "}" * 20)})], [e("e1", "trigger", "t")]), ["INVALID_EXPRESSION"]),
    ("retry policy on node without retry support", mutate(lambda d: d["nodes"][1].update(retryPolicy={"maxAttempts": 3})), ["INVALID_RETRY_POLICY"]),
    ("retry initial delay above max", wf([MT, HTTP("h", retryPolicy={"maxAttempts": 3, "initialDelayMs": 5000, "maxDelayMs": 1000})], [e("e1", "trigger", "h")]), ["INVALID_RETRY_POLICY"]),
    ("timeout on node without timeout support", mutate(lambda d: d["nodes"][1].update(timeoutMs=5000)), ["INVALID_TIMEOUT"]),
    ("http timeout above node maximum", wf([MT, HTTP("h", timeoutMs=600000)], [e("e1", "trigger", "h")]), ["INVALID_TIMEOUT"]),
    ("delay longer than workflow timeout", wf([MT, n("w", "delay", {"durationMs": 120000})], [e("e1", "trigger", "w")], timeoutMs=60000), ["INVALID_TIMEOUT"]),
    ("invalid cron (6 fields)", wf([n("trigger", "schedule_trigger", {"cron": "0 0 * * * *", "timezone": "UTC"}), LOG("a")], [e("e1", "trigger", "a")]), ["INVALID_CRON"]),
    ("invalid cron (out of range)", wf([n("trigger", "schedule_trigger", {"cron": "61 * * * *", "timezone": "UTC"}), LOG("a")], [e("e1", "trigger", "a")]), ["INVALID_CRON"]),
    ("invalid cron (macro)", wf([n("trigger", "schedule_trigger", {"cron": "@every 1h", "timezone": "UTC"}), LOG("a")], [e("e1", "trigger", "a")]), ["INVALID_CRON"]),
    ("invalid timezone", wf([n("trigger", "schedule_trigger", {"cron": "0 9 * * *", "timezone": "Mars/Olympus_Mons"}), LOG("a")], [e("e1", "trigger", "a")]), ["INVALID_TIMEZONE"]),
    ("GET with body", wf([MT, n("h", "http_request", {"method": "GET", "url": "http://x", "body": {"a": 1}})], [e("e1", "trigger", "h")]), ["INVALID_NODE_CONFIG"]),
    ("credential placement without credential", wf([MT, n("h", "http_request", {"method": "GET", "url": "http://x", "credentialPlacement": {"in": "header", "name": "X-Key"}})], [e("e1", "trigger", "h")]), ["INVALID_NODE_CONFIG"]),
    ("exists comparison with right operand", wf([MT, n("c", "condition", {"condition": {"left": "{{ $trigger.body.x }}", "op": "exists", "right": 1}})], [e("e1", "trigger", "c")]), ["INVALID_NODE_CONFIG"]),
]

def dump(name, data):
    (OUT / name).write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n")

dump("valid.json", [{"description": d, "definition": w} for d, w in valid])
dump("invalid.json", [{"description": d, "definition": w, "expectedErrors": codes} for d, w, codes in invalid])
print(f"{len(valid)} valid, {len(invalid)} invalid")

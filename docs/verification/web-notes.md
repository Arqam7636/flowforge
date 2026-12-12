# Web application (`apps/web`) — implementation and verification notes

Status: **implemented; unit-tested; not yet exercised against the real API** (visual check was
done against a throwaway mock API kept outside the repository — see "Visual check").

## What was built

React 19 SPA (Vite 8, React Router 8 data router, TanStack Query 5, Zustand 5, Tailwind 4,
Radix primitives via `radix-ui`, React Hook Form + Zod 4, Recharts 3, `@xyflow/react` 13,
lucide-react, sonner, cmdk). All server access goes through `@flowforge/api-client`
(`createApiClient`, generated `paths` types) with cookie sessions and the CSRF token from
`/auth/me` attached to unsafe methods. Client-side graph validation uses
`@flowforge/workflow-schema` (`validateWorkflow`, `NODE_REGISTRY`, `analyzeExpression`,
`validateCron`, timezone list); UI-only permission hints use `hasPermission`/`assignableRoles`
from `@flowforge/contracts`.

Pages: login, register, forgot/reset password, accept invitation, account (sessions + password
change), workspace shell (switcher, create workspace, nav filtered by permission, user menu with
light/dark/system theme), overview dashboard (range 24 h/7 d/30 d, figures, stacked chart, recent
executions, recently modified workflows — all from `getOverview`), workflows list (debounced
search, active/archived, sort, cursor "load more", create, import with local validation preview,
duplicate/archive/restore/export), workflow builder, executions list (status multi-filter,
trigger, date range, search, cursor pagination, polling while active), execution detail (read-only
graph of the immutable version with live node states and edge activation, timeline, node drawer
with attempts/errors/output, OUTCOME_UNKNOWN explanation, cancel/re-run with confirmation),
credentials (write-only secrets, versioned replace, revoke), schedules (enable/pause, optimistic),
webhooks (copy URL, enable/disable, rotate secret shown once, signing example), workspace settings
(general, members/roles/remove/transfer ownership, invitations with one-time accept link, audit
log with cursor pagination), 404 and route error boundaries.

Workflow builder: palette (grouped, searchable, drag-and-drop or click-to-add; second trigger
blocked), canvas (typed handles; condition `true`/`false` outputs; `isValidConnection` + a toast
explaining refusals: no edges into triggers, one input unless Merge, no duplicates, no cycles),
delete, box/multi-select, copy/paste with id remapping and offset, bounded undo/redo (100 steps,
coalesced typing), zoom/pan/fit, minimap, dot grid, shortcuts dialog (`?`), Cmd/Ctrl+K command
palette (find/focus or add node), per-type inspector forms (HTTP, condition builder with
all/any/not, transform JSON, delay with units, log, email, schedule with cron/timezone validation,
webhook endpoint info, manual/merge info), retry policy and timeout sections, node rename that
rewrites `$nodes.<id>.output` references, reference helper, workflow settings (timeout, parallelism,
variables), bottom panel (client + server validation with "show node", recent runs with live
status), toolbar (inline rename, version/draft badge, revision, save state, undo/redo, history,
export, save, publish, run). Saving: explicit save (Cmd/Ctrl+S) plus 2 s debounced autosave through
`DraftSaver` (single-flight, re-saves edits made during a save, sends the base revision; a 409
pauses autosave and opens a "Load theirs / Keep mine" dialog; local edits are never dropped
silently). Publishing validates locally first, flushes the draft, maps a 422 response's
`errors[]` to issues, and shows the webhook secret once. Run uses an `Idempotency-Key` per dialog
submission. Presentation (positions/viewport) is saved separately from the definition. Read-only
for viewers, archived workflows and screens narrower than 768 px (with an explanatory banner).

SSE: `useExecutionStream` backfills persisted events over REST (`/events?after=`), then opens
`EventSource(…/stream?after=<lastSeq>)`. Events are deduplicated and ordered by `seq` in a pure
reducer; `reset` reloads the snapshot and resumes from its `lastEventSeq`; `end` closes; if the
browser gives up retrying, the hook reconnects with exponential backoff (1 s → 30 s) using `after=`.
Any frame (event or heartbeat) marks the connection live. Node outputs and status are refreshed
(throttled) from the query cache on relevant events.

## Structure

```
apps/web/src
  app/            router (lazy routes), providers (QueryClient, 401 → session re-check), error boundaries
  components/ui/  small Radix-based primitives (button, input, field, dialog/sheet, menu, tabs, tooltip, …)
  components/status/  status/state label+tone+icon tables and badges
  features/
    auth/ shell/ overview/ workflows/ executions/ credentials/ schedules/ webhooks/ settings/ account/
    editor/
      model/      graph conversion, connection rules, Zustand editor store (undo/redo, clipboard), DraftSaver
      canvas/     React Flow canvas, memoised node card, read-only graph (versions, executions)
      panels/     palette, inspector + per-type forms, condition builder, JSON/expression fields, bottom panel
      dialogs/    run, publish result, conflict, version history, shortcuts, command palette
  lib/            api wrapper (ApiError/RFC 9457), query-key factory, formatting, theme, zod (jitless)
  test/           Vitest setup and render helpers
```

## Verification (commands run on this machine, Node 24.24.0)

| Command                                                  | Result                                                                                                                                                                                                              |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm --filter @flowforge/web typecheck`                 | pass                                                                                                                                                                                                                |
| `pnpm exec eslint apps/web --max-warnings 0` (repo root) | pass (0 problems)                                                                                                                                                                                                   |
| `pnpm --filter @flowforge/web test`                      | **72 tests in 8 files, all passing**                                                                                                                                                                                |
| `pnpm --filter @flowforge/web build`                     | pass, no chunk-size warnings                                                                                                                                                                                        |
| `vitest run --coverage`                                  | overall lines 25.2 % (pages/components are not unit-tested); core logic: `model/connection.ts` 100 % lines, `model/store.ts` 91.7 %, `model/graph.ts` 89.6 %, `model/draft-saver.ts` 85.4 %, `edge-states.ts` 100 % |

Tests cover: graph ↔ definition round trip (runtime/selection never leak), auto-layout, id
generation, ancestors; connection rules (triggers, fan-in, duplicates, cycles, handles); editor
store (undo/redo, coalescing, history bound, copy/paste with remap and no duplicate trigger, delete
cascades, drag history, rename rewriting references, optional-field removal); DraftSaver (debounce,
single-flight + re-save, 409 conflict pause, error then recovery, no-op flush); SSE reducer (order,
dedupe, identity on no-op, out-of-order, retries/terminal, reset, backoff); edge activation; status
presentation (text + icon for every state); permission-aware navigation and the non-member
redirect; HTTP/schedule form behaviour; credential form validation and write-only payload mapping;
import parsing; open-redirect protection for `?next=`; formatting helpers.

Bundle (minified / gzip, KiB), from `vite build`:

| Chunk                                                   | Size  | gzip  |
| ------------------------------------------------------- | ----- | ----- |
| `framework` (react, react-dom, react-router)            | 315.7 | 99.6  |
| `index` (app shell, query, radix, sonner)               | 155.6 | 49.2  |
| `readonly-graph` (@xyflow/react + canvas)               | 244.1 | 83.1  |
| `executions-chart` (Recharts, lazy inside the overview) | 404.5 | 113.7 |
| `editor-page`                                           | 95.9  | 30.4  |
| `schemas` (Zod, only on form routes)                    | 90.5  | 25.6  |
| CSS                                                     | 46.7  | 9.3   |

The editor, React Flow, Recharts, Zod and the precompiled workflow validators are all outside the
initial chunk. `vite.config.ts` marks `packages/contracts` and `packages/workflow-schema` as
side-effect-free for the bundler (their only module-level side effect is registering Zod schemas
for the server-side OpenAPI generator), which removed every unused contract schema and validator
from the entry chunk (806 KiB → 156 KiB minified).

## Required Content-Security-Policy

The app needs no inline scripts and no `eval`:

```
default-src 'self';
script-src 'self';
style-src 'self' 'unsafe-inline';
img-src 'self' data:;
font-src 'self';
connect-src 'self';
object-src 'none';
base-uri 'self';
form-action 'self';
frame-ancestors 'none'
```

- `style-src 'unsafe-inline'` is needed for style **attributes** set by React Flow (node
  transforms), Recharts and Radix (popper positioning). No `<style>` injection or inline `<script>`
  is used; the theme class is applied from `main.tsx`, not an inline script.
- `script-src` has no `'unsafe-eval'`: workflow JSON Schemas are precompiled (ajv standalone), and
  Zod runs in `jitless` mode (`src/lib/zod.ts`) so it never probes `new Function`. The only other
  `Function(...)` in the bundle (decimal.js-light inside Recharts) is unreachable in browsers.
- Fonts (IBM Plex Sans/Mono via `@fontsource`) are bundled and served from the same origin.
- The API and SSE stream are same-origin (`/api/v1`), so `connect-src 'self'` suffices.
- No `dangerouslySetInnerHTML`, `eval` or `new Function` exists in `apps/web/src`; workflow
  inputs and outputs are rendered as escaped text.

## Contract gaps found (packages were not changed)

1. **SSE resume parameter.** `streamExecution` documents only the `Last-Event-ID` header.
   `EventSource` sends it automatically on its own reconnects, but a fresh connection (first open,
   or our manual reconnect after the browser gave up) cannot set headers. The UI therefore sends
   `?after=<seq>`; the API must accept `after` as a query parameter, with `Last-Event-ID` taking
   precedence when both are present.
2. **Publish 422 body.** The UI expects `problem.errors[]` entries with `code` (a workflow
   `VALIDATION_CODES` value), `message` and `path` (a JSON pointer such as `/nodes/3/config/url`);
   it derives `nodeId` from `/nodes/<index>`. `ProblemDetails.errors[].code` is a free string in
   the contract.
3. **Edge activation in the execution view** is inferred client-side from node states plus the
   condition node's `output.result`. A role without `executions.read_payloads` gets `output: null`,
   so condition branches stay unresolved in the graph for viewers. An edge-state field (or the
   selected handle) on `NodeExecution` would remove the inference.
4. **Execution event payloads** are untyped (`Record<string, unknown>`). The timeline reads
   `payload.error.message`, `payload.message`, `payload.nextAttemptAt` and `payload.reason` when
   present.
5. **URLs from the API** (`WebhookEndpoint.url`, `CreatedInvitation.acceptUrl`, publish
   `webhook.url`) may be relative; the UI resolves them against `window.location.origin`. Behind a
   reverse proxy with a different public origin, the API should return absolute public URLs.
6. **Bundle hygiene.** `@flowforge/contracts` and `@flowforge/workflow-schema` do not declare
   `"sideEffects": false` or a lightweight `./permissions` subpath. This was worked around in the
   web Vite config; declaring it in the packages would make the workaround unnecessary.

## Visual check

Ran `vite` against a temporary mock of `/api/v1` written in the session scratchpad (deleted;
**not** committed, and no fake data exists in the repo). Checked in Chrome at 1440 × 900: overview
(dark), workflow editor (palette, canvas, condition handles, inspector for an HTTP node), execution
detail (live states, retry/skip/running edges, timeline, nodes table) in dark and light themes. No
console errors. One issue was found and fixed: the "Live" indicator waited for the first heartbeat
because the dev proxy held SSE headers, so any frame now marks the stream live. The narrow-screen
layout could not be checked because the browser window would not resize below desktop width.
That behaviour is driven by a `max-width: 767px` media query and the read-only editor banner.

## Known limitations

- Not yet run end to end against `apps/api` + engine; Playwright journeys are pending integration.
- Overall unit coverage is low for page components (behaviour there is meant to be covered by
  Playwright); core editor/stream/save logic is unit-tested.
- WCAG 2.2 AA is targeted (labelled controls, focus rings, keyboard-operable menus and dialogs,
  text + icon for every state, `aria-live` for save and execution status, reduced motion) but has
  not been audited with an automated checker (e.g. axe) or a screen reader.
- The canvas itself is pointer-oriented: keyboard users can add, find, focus and delete nodes
  (command palette, Delete) and edit everything in the inspector, but cannot create connections by
  keyboard.
- Import shows local validation issues but cannot verify credential ids; exports strip them.

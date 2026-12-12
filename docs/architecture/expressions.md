# Value expressions and references (normative)

FlowForge never executes user-supplied code. Node configuration fields that accept dynamic
values use a small, declarative **value expression** language that is parsed and evaluated by a
bounded resolver. The control plane (TypeScript) parses expressions to validate syntax and
reference scoping at save/publish time; the worker (Go) evaluates them at run time. Both
implementations are checked against `tests/fixtures/expressions/*.json`.

## 1. Where expressions are allowed

| Node                 | Expression fields                                 |
| -------------------- | ------------------------------------------------- |
| `http_request`       | `url`, `headers[].value`, `query[].value`, `body` |
| `condition`          | `left`, `right` of every comparison               |
| `transform`          | `output`                                          |
| `log`                | `message`, `fields`                               |
| `email_notification` | `to[]`, `subject`, `text`                         |

All other config fields are literal.

## 2. Reference roots

| Root                     | Value                                                                                                                                                                                                                                                             |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `$trigger`               | Output of the trigger node. Manual: `{"body": <input>}`. Webhook: `{"body": <parsed JSON body>, "headers": {<allowlisted, lower-case>}, "query": {…}, "receivedAt": "<RFC3339>"}`. Schedule: `{"body": {}, "scheduledFor": "<RFC3339>", "firedAt": "<RFC3339>"}`. |
| `$nodes.<nodeId>.output` | Output of node `<nodeId>`, which must be a **transitive predecessor** (ancestor) of the node that uses the expression.                                                                                                                                            |
| `$vars`                  | `settings.variables` of the published version (non-sensitive scalars).                                                                                                                                                                                            |

Credentials are never referenced from expressions; nodes reference them by `credentialId`.

Path segments after the root: `.name` (`[A-Za-z_][A-Za-z0-9_]*`), `[<non-negative integer>]`,
or `["<any string>"]` (JSON string literal). At most 32 segments.

Examples: `$trigger.body.customerId`, `$nodes.fetch_customer.output.body.email`,
`$nodes.list.output.body.items[0]["display-name"]`, `$vars.environment`.

## 3. Templates

Any string inside an expression field is a template. A placeholder is `{{ <reference> }}` or
`{{ <reference> ?? <JSON literal> }}`, with optional surrounding whitespace inside the braces.

- If the whole string (ignoring leading/trailing whitespace) is exactly one placeholder, the
  result is the referenced JSON value **with its type preserved** (number stays number, object
  stays object).
- Otherwise placeholders are interpolated into the string: strings are inserted as-is,
  numbers/booleans use their JSON text, `null` inserts the empty string, and arrays/objects
  insert their compact JSON encoding.
- `??` supplies a default when the reference resolves to a missing value (absent key, index out
  of range, or traversal through a non-container). `null` is a present value.
- A missing value without a default is a **permanent** node error (`missing-value`), naming
  the reference. It is not retried.
- `{{` with no matching `}}`, an invalid reference, or an invalid default literal is a syntax
  error (`INVALID_EXPRESSION`) at validation time.

## 4. Operations

A JSON object with exactly one key that starts with `$` is an operation. Arguments are
themselves expressions.

| Operation                                                                      | Result                                                                                         |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| `{"$literal": v}`                                                              | `v` verbatim, not evaluated (escape hatch for objects with `$` keys or literal `{{`).          |
| `{"$concat": [a, b, …]}`                                                       | String concatenation (arguments interpolated like templates).                                  |
| `{"$lower": s}`, `{"$upper": s}`, `{"$trim": s}`                               | String transforms; non-strings are an error.                                                   |
| `{"$length": v}`                                                               | Length of a string (Unicode code points), array or object.                                     |
| `{"$add": [a, b]}`, `{"$sub": [a, b]}`, `{"$mul": [a, b]}`, `{"$div": [a, b]}` | Numeric (IEEE-754 double); non-numbers and division by zero are errors.                        |
| `{"$round": [x, digits]}`                                                      | Half away from zero, `digits` 0–10.                                                            |
| `{"$toString": v}`                                                             | Template interpolation rules.                                                                  |
| `{"$toNumber": v}`                                                             | Number from a number or a decimal string; otherwise an error.                                  |
| `{"$coalesce": [a, b, …]}`                                                     | First argument that is present and not `null`; missing references in arguments are not errors. |

Any other `$`-prefixed single key is `INVALID_EXPRESSION`. Objects with more than one key, or
with keys that do not start with `$`, are constructed objects whose values are evaluated
recursively; arrays are evaluated element-wise.

## 5. Bounds

- Maximum nesting depth of operations/objects/arrays: **16** → `INVALID_EXPRESSION` /
  `expression-too-deep`.
- Maximum evaluated result size: `ENGINE_MAX_OUTPUT_BYTES` (default 256 KiB) →
  `expression-result-too-large` (permanent).
- Resolution is a single pass over the expression tree; references are looked up in already
  persisted outputs. There is no recursion through referenced values, loops or user functions.

## 6. Condition semantics

`{"left": X, "op": OP, "right": Y}` with both sides evaluated as expressions.

| Op                       | True when                                                                                                                 |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| `eq` / `neq`             | Deep JSON equality (numbers compared numerically, object key order ignored) / its negation.                               |
| `gt`, `gte`, `lt`, `lte` | Both numbers (numeric order) or both strings (code-point order). Other type combinations are **false**.                   |
| `contains`               | String contains substring; array contains a deep-equal element; object has the key (Y must be a string). Otherwise false. |
| `exists` / `not_exists`  | Left is present and not `null` / the opposite. A missing reference here is not an error. `right` must be absent.          |

`all` / `any` short-circuit left to right; `not` negates. The node output is
`{"result": <bool>}` and the selected handle is `"true"` or `"false"`.

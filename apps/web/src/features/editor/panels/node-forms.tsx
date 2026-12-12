import timezones from '@flowforge/workflow-schema/schema/timezones.json';
import { validateCron } from '@flowforge/workflow-schema';
import { useId } from 'react';
import { Field } from '@/components/ui/field';
import { Input, NativeSelect, Textarea } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { CopyButton } from '@/components/ui/copy-button';
import { useCredentials, useWorkflowWebhook } from '@/features/workflows/api';
import { useCan } from '@/features/auth/session';
import { ConditionBuilder, type Condition } from './condition-builder';
import { ExpressionInput } from './expression-input';
import { JsonField } from './json-field';
import { KeyValueEditor, type KeyValue } from './key-value-editor';

export interface FormProps {
  config: Record<string, unknown>;
  /** Merge a patch into the config. `undefined` values remove keys. `key` coalesces undo steps. */
  set: (patch: Record<string, unknown>, key: string) => void;
  readOnly: boolean;
  workspaceId: string;
  workflowId: string;
  isPublished: boolean;
}

const asString = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
const asKv = (v: unknown): KeyValue[] => (Array.isArray(v) ? (v as KeyValue[]) : []);

function CredentialSelect({
  workspaceId,
  types,
  value,
  onChange,
  readOnly,
  label,
  optionalLabel,
}: {
  workspaceId: string;
  types: string[];
  value: unknown;
  onChange: (id: string | undefined) => void;
  readOnly: boolean;
  label: string;
  optionalLabel: string;
}) {
  const id = useId();
  const canRead = useCan(workspaceId, 'credentials.read');
  const credentials = useCredentials(workspaceId, canRead);
  const options = (credentials.data?.items ?? []).filter(
    (c) => types.includes(c.type) && !c.revokedAt,
  );
  const current = typeof value === 'string' ? value : '';
  const missing = current && credentials.isSuccess && !options.some((c) => c.id === current);
  return (
    <Field
      id={id}
      label={label}
      error={
        missing ? 'This credential no longer exists or was revoked. Choose another.' : undefined
      }
      hint={!canRead ? 'You cannot list credentials in this workspace.' : undefined}
    >
      <NativeSelect
        id={id}
        value={current}
        disabled={readOnly || !canRead}
        onChange={(e) => onChange(e.target.value || undefined)}
      >
        <option value="">{optionalLabel}</option>
        {missing ? <option value={current}>Unavailable credential</option> : null}
        {options.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name} ({c.type.replace('_', ' ')})
          </option>
        ))}
      </NativeSelect>
    </Field>
  );
}

export function HttpRequestForm({ config, set, readOnly, workspaceId }: FormProps) {
  const ids = {
    method: useId(),
    format: useId(),
    max: useId(),
    idem: useId(),
    key: useId(),
    place: useId(),
    placeName: useId(),
  };
  const method = asString(config.method, 'GET');
  const credentials = useCredentials(workspaceId, useCan(workspaceId, 'credentials.read'));
  const selected = credentials.data?.items.find((c) => c.id === config.credentialId);
  const placement = config.credentialPlacement as
    { in: 'header' | 'query'; name: string } | undefined;
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-[110px_1fr] gap-2">
        <Field id={ids.method} label="Method">
          <NativeSelect
            id={ids.method}
            value={method}
            disabled={readOnly}
            onChange={(e) =>
              set(
                {
                  method: e.target.value,
                  ...(e.target.value === 'GET' ? { body: undefined } : {}),
                },
                'method',
              )
            }
          >
            {['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => (
              <option key={m}>{m}</option>
            ))}
          </NativeSelect>
        </Field>
        <ExpressionInput
          label="URL"
          value={asString(config.url)}
          readOnly={readOnly}
          placeholder="https://api.example.com/items/{{ $trigger.body.id }}"
          hint="Outbound requests go through the egress policy."
          onChange={(url) => set({ url }, 'url')}
        />
      </div>
      <KeyValueEditor
        label="Headers"
        items={asKv(config.headers)}
        readOnly={readOnly}
        onChange={(headers) => set({ headers: headers.length ? headers : undefined }, 'headers')}
      />
      <KeyValueEditor
        label="Query parameters"
        items={asKv(config.query)}
        readOnly={readOnly}
        onChange={(query) => set({ query: query.length ? query : undefined }, 'query')}
      />
      {method !== 'GET' ? (
        <JsonField
          label="JSON body"
          value={config.body}
          optional
          expression
          readOnly={readOnly}
          hint="Sent as application/json. Strings may contain {{ references }}."
          onChange={(body) => set({ body }, 'body')}
        />
      ) : null}
      <CredentialSelect
        workspaceId={workspaceId}
        label="Credential"
        optionalLabel="No authentication"
        types={['http_bearer', 'api_key', 'http_basic']}
        value={config.credentialId}
        readOnly={readOnly}
        onChange={(credentialId) =>
          set(
            { credentialId, ...(credentialId ? {} : { credentialPlacement: undefined }) },
            'credential',
          )
        }
      />
      {selected?.type === 'api_key' ? (
        <div className="grid grid-cols-[110px_1fr] gap-2">
          <Field id={ids.place} label="Send key in">
            <NativeSelect
              id={ids.place}
              value={placement?.in ?? 'header'}
              disabled={readOnly}
              onChange={(e) =>
                set(
                  {
                    credentialPlacement: {
                      in: e.target.value,
                      name: placement?.name ?? 'X-API-Key',
                    },
                  },
                  'placement',
                )
              }
            >
              <option value="header">Header</option>
              <option value="query">Query</option>
            </NativeSelect>
          </Field>
          <Field id={ids.placeName} label="Name">
            <Input
              id={ids.placeName}
              className="font-mono text-xs"
              value={placement?.name ?? ''}
              placeholder="X-API-Key"
              readOnly={readOnly}
              onChange={(e) =>
                set(
                  { credentialPlacement: { in: placement?.in ?? 'header', name: e.target.value } },
                  'placement',
                )
              }
            />
          </Field>
        </div>
      ) : null}
      <div className="grid grid-cols-2 gap-2">
        <Field id={ids.format} label="Response format">
          <NativeSelect
            id={ids.format}
            value={asString(config.responseFormat, 'auto')}
            disabled={readOnly}
            onChange={(e) =>
              set(
                { responseFormat: e.target.value === 'auto' ? undefined : e.target.value },
                'format',
              )
            }
          >
            <option value="auto">Detect</option>
            <option value="json">JSON</option>
            <option value="text">Text</option>
          </NativeSelect>
        </Field>
        <Field id={ids.max} label="Max response size (KiB)">
          <Input
            id={ids.max}
            type="number"
            min={1}
            max={5120}
            readOnly={readOnly}
            value={
              typeof config.maxResponseBytes === 'number'
                ? Math.round(config.maxResponseBytes / 1024)
                : ''
            }
            placeholder="Server default"
            onChange={(e) =>
              set(
                { maxResponseBytes: e.target.value ? Number(e.target.value) * 1024 : undefined },
                'max',
              )
            }
          />
        </Field>
      </div>
      <Field
        id={ids.idem}
        label="Safe to repeat"
        hint="Repeating a request that may already have succeeded is only automatic when it is safe. Unsafe requests with ambiguous outcomes are marked “outcome unknown”."
      >
        <NativeSelect
          id={ids.idem}
          value={config.idempotent === undefined ? 'default' : config.idempotent ? 'yes' : 'no'}
          disabled={readOnly}
          onChange={(e) =>
            set(
              { idempotent: e.target.value === 'default' ? undefined : e.target.value === 'yes' },
              'idempotent',
            )
          }
        >
          <option value="default">
            Decide by method ({['GET', 'PUT', 'DELETE'].includes(method) ? 'safe' : 'not safe'} for{' '}
            {method})
          </option>
          <option value="yes">Yes — the server deduplicates or the call has no side effects</option>
          <option value="no">No — never repeat automatically after an ambiguous failure</option>
        </NativeSelect>
      </Field>
      <div className="flex items-center justify-between gap-3">
        <label htmlFor={ids.key} className="text-[13px]">
          <span className="font-medium">Send Idempotency-Key header</span>
          <span className="block text-xs text-muted-foreground">
            Stable per node execution, so cooperating APIs can drop duplicates.
          </span>
        </label>
        <Switch
          id={ids.key}
          checked={config.sendIdempotencyKey === true}
          disabled={readOnly}
          onCheckedChange={(v) => set({ sendIdempotencyKey: v || undefined }, 'idemkey')}
        />
      </div>
    </div>
  );
}

export function ConditionForm({ config, set, readOnly }: FormProps) {
  const condition = (config.condition ?? { left: '', op: 'eq', right: '' }) as Condition;
  return (
    <div className="flex flex-col gap-3">
      <p className="text-[13px] text-muted-foreground">
        The node takes its <span className="font-medium text-success">true</span> or{' '}
        <span className="font-medium text-danger">false</span> output. Downstream nodes on the other
        branch are skipped.
      </p>
      <ConditionBuilder
        value={condition}
        readOnly={readOnly}
        onChange={(c) => set({ condition: c }, 'condition')}
      />
      <details className="text-[13px]">
        <summary className="cursor-pointer text-muted-foreground">Edit as JSON</summary>
        <div className="mt-2">
          <JsonField
            label="Condition"
            value={condition}
            readOnly={readOnly}
            rows={8}
            onChange={(c) => set({ condition: c }, 'condition')}
          />
        </div>
      </details>
    </div>
  );
}

export function TransformForm({ config, set, readOnly }: FormProps) {
  return (
    <JsonField
      label="Output"
      value={config.output}
      expression
      rows={14}
      readOnly={readOnly}
      hint='Build the output with {{ references }} and operations such as {"$upper": "..."}, {"$concat": [...]}, {"$add": [a, b]}.'
      onChange={(output) => set({ output: output ?? {} }, 'output')}
    />
  );
}

const UNITS = [
  ['s', 1000, 'seconds'],
  ['m', 60_000, 'minutes'],
  ['h', 3_600_000, 'hours'],
  ['d', 86_400_000, 'days'],
] as const;

export function DelayForm({ config, set, readOnly }: FormProps) {
  const id = useId();
  const ms = typeof config.durationMs === 'number' ? config.durationMs : 60_000;
  const unit = [...UNITS].reverse().find(([, f]) => ms % f === 0) ?? UNITS[0];
  return (
    <div className="flex flex-col gap-2">
      <Field
        id={id}
        label="Wait for"
        hint="The wake-up time is stored in the database, so the delay survives restarts. Between 1 second and 7 days."
      >
        <div className="flex gap-2">
          <Input
            id={id}
            type="number"
            min={1}
            readOnly={readOnly}
            value={ms / unit[1]}
            onChange={(e) =>
              set({ durationMs: Math.round(Number(e.target.value) * unit[1]) }, 'duration')
            }
          />
          <NativeSelect
            aria-label="Unit"
            className="w-32"
            value={unit[0]}
            disabled={readOnly}
            onChange={(e) => {
              const next = UNITS.find(([u]) => u === e.target.value)!;
              set({ durationMs: Math.round((ms / unit[1]) * next[1]) }, 'duration');
            }}
          >
            {UNITS.map(([u, , label]) => (
              <option key={u} value={u}>
                {label}
              </option>
            ))}
          </NativeSelect>
        </div>
      </Field>
    </div>
  );
}

export function LogForm({ config, set, readOnly }: FormProps) {
  const id = useId();
  return (
    <div className="flex flex-col gap-4">
      <Field id={id} label="Level">
        <NativeSelect
          id={id}
          value={asString(config.level, 'info')}
          disabled={readOnly}
          onChange={(e) => set({ level: e.target.value }, 'level')}
        >
          {['debug', 'info', 'warn', 'error'].map((l) => (
            <option key={l}>{l}</option>
          ))}
        </NativeSelect>
      </Field>
      <ExpressionInput
        label="Message"
        multiline
        value={asString(config.message)}
        readOnly={readOnly}
        hint="Up to 2000 characters. Secrets are redacted before storage."
        onChange={(message) => set({ message }, 'message')}
      />
      <JsonField
        label="Fields"
        value={config.fields}
        optional
        expression
        readOnly={readOnly}
        rows={5}
        hint="Optional structured fields (JSON object)."
        onChange={(fields) => set({ fields }, 'fields')}
      />
    </div>
  );
}

export function EmailForm({ config, set, readOnly, workspaceId }: FormProps) {
  const id = useId();
  const to = Array.isArray(config.to) ? (config.to as string[]) : [];
  return (
    <div className="flex flex-col gap-4">
      <Field id={id} label="Recipients" hint="One address or {{ reference }} per line, up to 10.">
        <Textarea
          id={id}
          rows={3}
          className="font-mono text-xs"
          readOnly={readOnly}
          value={to.join('\n')}
          onChange={(e) =>
            set(
              {
                to: e.target.value
                  .split('\n')
                  .map((s) => s.trim())
                  .filter(Boolean),
              },
              'to',
            )
          }
        />
      </Field>
      <ExpressionInput
        label="Subject"
        value={asString(config.subject)}
        readOnly={readOnly}
        onChange={(subject) => set({ subject }, 'subject')}
      />
      <ExpressionInput
        label="Text"
        multiline
        value={asString(config.text)}
        readOnly={readOnly}
        onChange={(text) => set({ text }, 'text')}
      />
      <CredentialSelect
        workspaceId={workspaceId}
        label="SMTP credential"
        optionalLabel="Server default transport"
        types={['smtp']}
        value={config.credentialId}
        readOnly={readOnly}
        onChange={(credentialId) => set({ credentialId }, 'credential')}
      />
      <p className="rounded-sm bg-warning-soft px-2.5 py-2 text-xs text-warning">
        Email is a non-repeatable side effect. If delivery may have happened but was not confirmed,
        the node is marked “outcome unknown” instead of retrying.
      </p>
    </div>
  );
}

export function ScheduleTriggerForm({ config, set, readOnly }: FormProps) {
  const ids = { cron: useId(), tz: useId(), list: useId(), policy: useId() };
  const cron = asString(config.cron);
  const tz = asString(config.timezone, 'UTC');
  const cronError = validateCron(cron);
  const tzValid = (timezones as string[]).includes(tz);
  return (
    <div className="flex flex-col gap-4">
      <Field
        id={ids.cron}
        label="Cron expression"
        error={cronError ?? undefined}
        hint="minute hour day-of-month month day-of-week — e.g. */15 9-17 * * 1-5"
      >
        <Input
          id={ids.cron}
          className="font-mono"
          value={cron}
          readOnly={readOnly}
          aria-invalid={!!cronError}
          onChange={(e) => set({ cron: e.target.value }, 'cron')}
        />
      </Field>
      <Field
        id={ids.tz}
        label="Timezone"
        error={tzValid ? undefined : 'Choose an IANA timezone from the list.'}
        hint="Daylight-saving gaps skip the missing local time; repeated hours fire once."
      >
        <Input
          id={ids.tz}
          list={ids.list}
          value={tz}
          readOnly={readOnly}
          aria-invalid={!tzValid}
          onChange={(e) => set({ timezone: e.target.value }, 'tz')}
        />
        <datalist id={ids.list}>
          {(timezones as string[]).map((z) => (
            <option key={z} value={z} />
          ))}
        </datalist>
      </Field>
      <Field
        id={ids.policy}
        label="After downtime"
        hint="Missed occurrences are never replayed in bulk."
      >
        <NativeSelect
          id={ids.policy}
          value={asString(config.missedRunPolicy, 'catch_up_one')}
          disabled={readOnly}
          onChange={(e) => set({ missedRunPolicy: e.target.value }, 'policy')}
        >
          <option value="catch_up_one">Run once to catch up</option>
          <option value="skip">Skip missed runs</option>
        </NativeSelect>
      </Field>
      <p className="text-xs text-muted-foreground">
        The schedule starts after you publish. Enable or pause it on the Schedules page.
      </p>
    </div>
  );
}

export function WebhookTriggerForm({ workspaceId, workflowId, isPublished }: FormProps) {
  const canRead = useCan(workspaceId, 'webhooks.read');
  const webhook = useWorkflowWebhook(workspaceId, workflowId, isPublished && canRead);
  return (
    <div className="flex flex-col gap-3 text-[13px]">
      <p className="text-muted-foreground">
        Starts the workflow when a request signed with the endpoint secret arrives. The parsed JSON
        body is available as <code className="font-mono text-xs">$trigger.body</code>.
      </p>
      {!isPublished ? (
        <p className="rounded-sm bg-surface-2 px-2.5 py-2 text-xs">
          Publish the workflow to create the endpoint and its signing secret.
        </p>
      ) : webhook.data ? (
        <div className="flex flex-col gap-1">
          <span className="font-medium">Endpoint</span>
          <div className="flex items-center gap-1 rounded-sm border border-border bg-surface-2 px-2 py-1">
            <code className="min-w-0 flex-1 truncate font-mono text-xs">
              {new URL(webhook.data.url, window.location.origin).toString()}
            </code>
            <CopyButton
              value={new URL(webhook.data.url, window.location.origin).toString()}
              label="Copy endpoint URL"
            />
          </div>
          <span className="text-xs text-muted-foreground">
            {webhook.data.enabled ? 'Receiving requests' : 'Disabled'} · manage on the Webhooks
            page.
          </span>
        </div>
      ) : webhook.isError ? (
        <p className="text-xs text-muted-foreground">
          No endpoint yet. It is created when a version with this trigger is published.
        </p>
      ) : null}
    </div>
  );
}

export function ManualTriggerForm() {
  return (
    <p className="text-[13px] text-muted-foreground">
      Start this workflow from the Run button or the API. The JSON input you provide becomes{' '}
      <code className="font-mono text-xs">$trigger.body</code>.
    </p>
  );
}

export function MergeForm() {
  return (
    <p className="text-[13px] text-muted-foreground">
      Waits until every incoming branch has finished or been skipped, then runs if at least one
      branch succeeded. Its output lists each branch in node-id order:{' '}
      <code className="font-mono text-xs">
        {'{ branches: [{ node, output }], skipped: [...] }'}
      </code>
      .
    </p>
  );
}

/** Renders the configuration form for a node type. */
export function NodeForm({ type, ...props }: FormProps & { type: string }) {
  switch (type) {
    case 'http_request':
      return <HttpRequestForm {...props} />;
    case 'condition':
      return <ConditionForm {...props} />;
    case 'transform':
      return <TransformForm {...props} />;
    case 'delay':
      return <DelayForm {...props} />;
    case 'log':
      return <LogForm {...props} />;
    case 'email_notification':
      return <EmailForm {...props} />;
    case 'schedule_trigger':
      return <ScheduleTriggerForm {...props} />;
    case 'webhook_trigger':
      return <WebhookTriggerForm {...props} />;
    case 'manual_trigger':
      return <ManualTriggerForm />;
    case 'merge':
      return <MergeForm />;
    default:
      return (
        <p className="text-[13px]">
          This node type is not supported by this version of the editor.
        </p>
      );
  }
}

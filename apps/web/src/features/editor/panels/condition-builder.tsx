import { Plus, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input, NativeSelect } from '@/components/ui/input';
import { analyzeExpression } from '@flowforge/workflow-schema';

export type Condition =
  | { all: Condition[] }
  | { any: Condition[] }
  | { not: Condition }
  | { left: unknown; op: string; right?: unknown };

const OPS = [
  ['eq', 'equals'],
  ['neq', 'does not equal'],
  ['gt', 'is greater than'],
  ['gte', 'is at least'],
  ['lt', 'is less than'],
  ['lte', 'is at most'],
  ['contains', 'contains'],
  ['exists', 'exists'],
  ['not_exists', 'does not exist'],
] as const;

const UNARY = new Set(['exists', 'not_exists']);

/** Operand text ↔ value: JSON literals stay typed (5, true, "x", null); anything else is a template string. */
export function operandToText(v: unknown): string {
  if (typeof v === 'string') {
    try {
      JSON.parse(v);
      return JSON.stringify(v); // a string that looks like JSON must stay quoted
    } catch {
      return v;
    }
  }
  return v === undefined ? '' : JSON.stringify(v);
}

export function textToOperand(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function Comparison({
  value,
  onChange,
  onRemove,
  readOnly,
}: {
  value: { left: unknown; op: string; right?: unknown };
  onChange: (c: Condition) => void;
  onRemove?: () => void;
  readOnly?: boolean;
}) {
  const unary = UNARY.has(value.op);
  const leftText = operandToText(value.left);
  const leftInvalid =
    typeof value.left === 'string' && analyzeExpression(value.left).issues.length > 0;
  return (
    <div className="flex flex-col gap-1 rounded-sm border border-border bg-surface p-2">
      <Input
        aria-label="Left operand"
        aria-invalid={leftInvalid}
        className="h-7 font-mono text-xs"
        placeholder="{{ $trigger.body.amount }}"
        value={leftText}
        readOnly={readOnly}
        onChange={(e) => onChange({ ...value, left: textToOperand(e.target.value) })}
      />
      <div className="flex items-center gap-1.5">
        <NativeSelect
          aria-label="Operator"
          className="h-7 w-40 text-xs"
          value={value.op}
          disabled={readOnly}
          onChange={(e) => {
            const op = e.target.value;
            const next: { left: unknown; op: string; right?: unknown } = { left: value.left, op };
            if (!UNARY.has(op)) next.right = value.right ?? '';
            onChange(next);
          }}
        >
          {OPS.map(([op, label]) => (
            <option key={op} value={op}>
              {label}
            </option>
          ))}
        </NativeSelect>
        {!unary ? (
          <Input
            aria-label="Right operand"
            className="h-7 flex-1 font-mono text-xs"
            placeholder='100 or "text"'
            value={operandToText(value.right)}
            readOnly={readOnly}
            onChange={(e) => onChange({ ...value, right: textToOperand(e.target.value) })}
          />
        ) : (
          <span className="flex-1" />
        )}
        {onRemove && !readOnly ? (
          <Button variant="ghost" size="icon-sm" aria-label="Remove condition" onClick={onRemove}>
            <Trash2 />
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export function ConditionBuilder({
  value,
  onChange,
  depth = 0,
  onRemove,
  readOnly,
}: {
  value: Condition;
  onChange: (c: Condition) => void;
  depth?: number;
  onRemove?: () => void;
  readOnly?: boolean;
}) {
  if ('not' in value) {
    return (
      <div className="flex flex-col gap-1.5 rounded-sm border border-dashed border-border-strong p-2">
        <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
          <span>Not</span>
          {!readOnly ? (
            <Button variant="ghost" size="sm" onClick={() => onChange(value.not)}>
              Remove “not”
            </Button>
          ) : null}
        </div>
        <ConditionBuilder
          value={value.not}
          onChange={(c) => onChange({ not: c })}
          depth={depth + 1}
          readOnly={readOnly}
        />
      </div>
    );
  }
  if ('all' in value || 'any' in value) {
    const mode = 'all' in value ? 'all' : 'any';
    const items = 'all' in value ? value.all : value.any;
    const set = (next: Condition[]) => onChange(mode === 'all' ? { all: next } : { any: next });
    return (
      <div className="flex flex-col gap-1.5 rounded-sm border border-border-strong bg-surface-2/50 p-2">
        <div className="flex items-center gap-1.5 text-xs">
          <NativeSelect
            aria-label="Group mode"
            className="h-7 w-auto text-xs"
            value={mode}
            disabled={readOnly}
            onChange={(e) => onChange(e.target.value === 'all' ? { all: items } : { any: items })}
          >
            <option value="all">All of these are true</option>
            <option value="any">Any of these is true</option>
          </NativeSelect>
          {onRemove && !readOnly ? (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Remove group"
              className="ml-auto"
              onClick={onRemove}
            >
              <Trash2 />
            </Button>
          ) : null}
        </div>
        {items.map((c, i) => (
          <ConditionBuilder
            key={i}
            value={c}
            depth={depth + 1}
            readOnly={readOnly}
            onChange={(n) => set(items.map((x, j) => (j === i ? n : x)))}
            onRemove={items.length > 1 ? () => set(items.filter((_, j) => j !== i)) : undefined}
          />
        ))}
        {!readOnly && depth < 3 ? (
          <div className="flex gap-1">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => set([...items, { left: '', op: 'eq', right: '' }])}
            >
              <Plus /> Condition
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => set([...items, { all: [{ left: '', op: 'eq', right: '' }] }])}
            >
              <Plus /> Group
            </Button>
          </div>
        ) : null}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1">
      <Comparison value={value} onChange={onChange} onRemove={onRemove} readOnly={readOnly} />
      {!readOnly && depth === 0 ? (
        <div className="flex gap-1">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onChange({ all: [value, { left: '', op: 'eq', right: '' }] })}
          >
            <Plus /> And
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onChange({ any: [value, { left: '', op: 'eq', right: '' }] })}
          >
            <Plus /> Or
          </Button>
          <Button variant="ghost" size="sm" onClick={() => onChange({ not: value })}>
            Negate
          </Button>
        </div>
      ) : null}
    </div>
  );
}

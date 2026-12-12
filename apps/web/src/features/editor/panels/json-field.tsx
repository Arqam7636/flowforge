import { useId, useState } from 'react';
import { analyzeExpression } from '@flowforge/workflow-schema';
import { Textarea } from '@/components/ui/input';
import { cn } from '@/lib/utils';

interface JsonFieldProps {
  label: string;
  value: unknown;
  onChange: (value: unknown) => void;
  hint?: string;
  /** Allow clearing the field (empty text → undefined). */
  optional?: boolean;
  /** Validate templates/operations as a value expression. */
  expression?: boolean;
  rows?: number;
  readOnly?: boolean;
}

const pretty = (v: unknown) => (v === undefined ? '' : JSON.stringify(v, null, 2));

/**
 * JSON editor that only commits parseable values to the store. While the text does not parse,
 * the last valid value stays in the workflow and the error is shown inline.
 */
export function JsonField({
  label,
  value,
  onChange,
  hint,
  optional,
  expression,
  rows = 6,
  readOnly,
}: JsonFieldProps) {
  const id = useId();
  const [text, setText] = useState(() => pretty(value));
  const [error, setError] = useState<string | null>(null);

  // Follow external changes (undo/redo) by adjusting state during render: keep the user's own
  // formatting when it already represents the new value.
  const [prevValue, setPrevValue] = useState(value);
  if (prevValue !== value) {
    setPrevValue(value);
    let same: boolean;
    try {
      same = text.trim() !== '' && JSON.stringify(JSON.parse(text)) === JSON.stringify(value);
    } catch {
      same = false;
    }
    if (!same) {
      setText(pretty(value));
      setError(null);
    }
  }

  const issues = expression && value !== undefined ? analyzeExpression(value).issues : [];

  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-[13px] font-medium">
        {label}
      </label>
      <Textarea
        id={id}
        rows={rows}
        spellCheck={false}
        readOnly={readOnly}
        value={text}
        aria-invalid={!!error || issues.length > 0}
        aria-describedby={`${id}-msg`}
        className={cn('font-mono text-xs leading-relaxed')}
        onChange={(e) => {
          const next = e.target.value;
          setText(next);
          if (next.trim() === '' && optional) {
            setError(null);
            onChange(undefined);
            return;
          }
          try {
            const parsed: unknown = JSON.parse(next);
            setError(null);
            onChange(parsed);
          } catch (err) {
            setError(
              err instanceof Error ? `Not valid JSON yet: ${err.message}` : 'Not valid JSON yet',
            );
          }
        }}
      />
      <div id={`${id}-msg`} className="text-xs">
        {error ? <p className="text-danger">{error}</p> : null}
        {!error && issues.length > 0 ? (
          <ul className="text-danger">
            {issues.slice(0, 3).map((i) => (
              <li key={i.path + i.message}>
                {i.path ? <code className="font-mono">{i.path}</code> : null} {i.message}
              </li>
            ))}
          </ul>
        ) : null}
        {!error && issues.length === 0 && hint ? (
          <p className="text-muted-foreground">{hint}</p>
        ) : null}
      </div>
    </div>
  );
}

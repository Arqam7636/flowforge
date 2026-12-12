import { Plus, Trash2 } from 'lucide-react';
import { analyzeExpression } from '@flowforge/workflow-schema';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

export interface KeyValue {
  name: string;
  value: string;
}

export function KeyValueEditor({
  label,
  items,
  onChange,
  namePlaceholder = 'Name',
  valuePlaceholder = 'Value or {{ reference }}',
  readOnly,
}: {
  label: string;
  items: KeyValue[];
  onChange: (items: KeyValue[]) => void;
  namePlaceholder?: string;
  valuePlaceholder?: string;
  readOnly?: boolean;
}) {
  const update = (i: number, patch: Partial<KeyValue>) =>
    onChange(items.map((it, j) => (j === i ? { ...it, ...patch } : it)));
  return (
    <fieldset className="flex flex-col gap-1.5">
      <legend className="mb-1 text-[13px] font-medium">{label}</legend>
      {items.length === 0 ? <p className="text-xs text-muted-foreground">None.</p> : null}
      {items.map((it, i) => {
        const invalid = analyzeExpression(it.value).issues.length > 0;
        return (
          <div key={i} className="flex items-center gap-1.5">
            <Input
              aria-label={`${label} ${i + 1} name`}
              value={it.name}
              placeholder={namePlaceholder}
              readOnly={readOnly}
              onChange={(e) => update(i, { name: e.target.value })}
              className="h-7 w-2/5 font-mono text-xs"
            />
            <Input
              aria-label={`${label} ${i + 1} value`}
              aria-invalid={invalid}
              value={it.value}
              placeholder={valuePlaceholder}
              readOnly={readOnly}
              onChange={(e) => update(i, { value: e.target.value })}
              className="h-7 flex-1 font-mono text-xs"
            />
            {!readOnly ? (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`Remove ${label} ${i + 1}`}
                onClick={() => onChange(items.filter((_, j) => j !== i))}
              >
                <Trash2 />
              </Button>
            ) : null}
          </div>
        );
      })}
      {!readOnly ? (
        <Button
          variant="ghost"
          size="sm"
          className="self-start"
          onClick={() => onChange([...items, { name: '', value: '' }])}
        >
          <Plus /> Add
        </Button>
      ) : null}
    </fieldset>
  );
}

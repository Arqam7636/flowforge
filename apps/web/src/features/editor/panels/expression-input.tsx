import { useId } from 'react';
import { analyzeExpression } from '@flowforge/workflow-schema';
import { Input, Textarea } from '@/components/ui/input';

interface ExpressionInputProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  hint?: string;
  multiline?: boolean;
  readOnly?: boolean;
  id?: string;
}

/** Text field that accepts `{{ reference }}` templates and validates them as you type. */
export function ExpressionInput({
  label,
  value,
  onChange,
  placeholder,
  hint,
  multiline,
  readOnly,
  id: givenId,
}: ExpressionInputProps) {
  const autoId = useId();
  const id = givenId ?? autoId;
  const issues = analyzeExpression(value).issues;
  const describedBy = `${id}-msg`;
  const common = {
    id,
    value,
    placeholder,
    readOnly,
    spellCheck: false,
    'aria-invalid': issues.length > 0,
    'aria-describedby': describedBy,
    onChange: (e: { target: { value: string } }) => onChange(e.target.value),
  };
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="text-[13px] font-medium">
        {label}
      </label>
      {multiline ? (
        <Textarea rows={4} className="font-mono text-xs" {...common} />
      ) : (
        <Input className="font-mono text-xs" {...common} />
      )}
      <p
        id={describedBy}
        className={issues.length ? 'text-xs text-danger' : 'text-xs text-muted-foreground'}
      >
        {issues.length ? issues[0]!.message : hint}
      </p>
    </div>
  );
}

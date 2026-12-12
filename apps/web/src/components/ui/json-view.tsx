import { cn } from '@/lib/utils';
import { CopyButton } from './copy-button';

/**
 * Renders JSON as plain text. Workflow inputs/outputs are untrusted; they are never interpreted as
 * HTML — React escapes the string, and there is no dangerouslySetInnerHTML anywhere in the app.
 */
export function JsonView({
  value,
  className,
  maxHeight = 'max-h-80',
  emptyLabel = 'No data',
}: {
  value: unknown;
  className?: string;
  maxHeight?: string;
  emptyLabel?: string;
}) {
  if (value === undefined || value === null) {
    return <p className="text-[13px] text-muted-foreground">{emptyLabel}</p>;
  }
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return (
    <div
      className={cn('group relative rounded-sm border border-border bg-surface-2/60', className)}
    >
      <div className="absolute right-1 top-1 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
        <CopyButton value={text} label="Copy JSON" />
      </div>
      <pre className={cn('overflow-auto p-3 font-mono text-xs leading-relaxed', maxHeight)}>
        {text}
      </pre>
    </div>
  );
}

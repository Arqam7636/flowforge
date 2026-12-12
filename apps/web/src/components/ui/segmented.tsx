import { cn } from '@/lib/utils';

/** Small single-choice button group (e.g. time range). */
export function Segmented<T extends string>({
  value,
  onChange,
  options,
  label,
}: {
  value: T;
  onChange: (v: T) => void;
  options: Array<{ value: T; label: string }>;
  label: string;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className="inline-flex rounded-sm border border-border-strong bg-surface p-0.5"
    >
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          aria-pressed={value === o.value}
          onClick={() => onChange(o.value)}
          className={cn(
            'h-6 rounded-[3px] px-2.5 text-xs font-medium text-muted-foreground hover:text-foreground',
            value === o.value &&
              'bg-surface-2 text-foreground shadow-[inset_0_0_0_1px_var(--border)]',
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

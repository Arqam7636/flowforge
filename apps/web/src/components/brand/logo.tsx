import { cn } from '@/lib/utils';

/** Wordmark: a square "F" glyph built from three bars, echoing a node with branching outputs. */
export function Logo({ className, withText = true }: { className?: string; withText?: boolean }) {
  return (
    <span
      className={cn('inline-flex items-center gap-2 font-semibold tracking-[-0.015em]', className)}
    >
      <svg viewBox="0 0 32 32" aria-hidden className="size-6 shrink-0">
        <rect width="32" height="32" rx="6" fill="var(--accent)" />
        <path d="M9 9h14v3.5H12.8V15H21v3.5h-8.2V23H9z" fill="var(--accent-foreground)" />
      </svg>
      {withText ? (
        <span className="text-[15px]">FlowForge</span>
      ) : (
        <span className="sr-only">FlowForge</span>
      )}
    </span>
  );
}

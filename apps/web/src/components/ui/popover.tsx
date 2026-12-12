import { Popover as P } from 'radix-ui';
import { cn } from '@/lib/utils';

export const Popover = P.Root;
export const PopoverTrigger = P.Trigger;
export const PopoverAnchor = P.Anchor;

export function PopoverContent({
  className,
  align = 'start',
  ...props
}: React.ComponentProps<typeof P.Content>) {
  return (
    <P.Portal>
      <P.Content
        align={align}
        sideOffset={4}
        className={cn(
          'z-50 rounded-md border border-border bg-surface p-3 shadow-[var(--shadow-overlay)]',
          className,
        )}
        {...props}
      />
    </P.Portal>
  );
}

import { Checkbox as C, Switch as S } from 'radix-ui';
import { Check } from 'lucide-react';
import { cn } from '@/lib/utils';

export function Switch({ className, ...props }: React.ComponentProps<typeof S.Root>) {
  return (
    <S.Root
      className={cn(
        'relative inline-flex h-[18px] w-8 shrink-0 cursor-pointer items-center rounded-full border border-border-strong bg-surface-2 transition-colors data-[state=checked]:border-accent data-[state=checked]:bg-accent disabled:cursor-not-allowed disabled:opacity-50',
        className,
      )}
      {...props}
    >
      <S.Thumb className="block size-3 translate-x-[2px] rounded-full bg-muted-foreground transition-transform data-[state=checked]:translate-x-[15px] data-[state=checked]:bg-accent-foreground" />
    </S.Root>
  );
}

export function Checkbox({ className, ...props }: React.ComponentProps<typeof C.Root>) {
  return (
    <C.Root
      className={cn(
        'flex size-4 shrink-0 items-center justify-center rounded-[3px] border border-border-strong bg-surface data-[state=checked]:border-accent data-[state=checked]:bg-accent',
        className,
      )}
      {...props}
    >
      <C.Indicator>
        <Check className="size-3 text-accent-foreground" strokeWidth={3} />
      </C.Indicator>
    </C.Root>
  );
}

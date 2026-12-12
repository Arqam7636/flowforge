import { Dialog, DialogContent } from '@/components/ui/dialog';
import { Kbd } from '@/components/ui/states';

const mod =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';

const SHORTCUTS: Array<[string, string[]]> = [
  ['Save draft', [mod, 'S']],
  ['Undo', [mod, 'Z']],
  ['Redo', [mod, 'Shift', 'Z']],
  ['Copy selected nodes', [mod, 'C']],
  ['Paste', [mod, 'V']],
  ['Delete selection', ['Backspace']],
  ['Find or add a node', [mod, 'K']],
  ['Select several nodes', ['Shift', 'drag']],
  ['Add to selection', [mod, 'click']],
  ['Show shortcuts', ['?']],
];

export function ShortcutsDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title="Keyboard shortcuts" size="sm">
        <dl className="flex flex-col gap-2 text-[13px]">
          {SHORTCUTS.map(([label, keys]) => (
            <div key={label} className="flex items-center justify-between gap-4">
              <dt>{label}</dt>
              <dd className="flex gap-1">
                {keys.map((k) => (
                  <Kbd key={k}>{k}</Kbd>
                ))}
              </dd>
            </div>
          ))}
        </dl>
      </DialogContent>
    </Dialog>
  );
}

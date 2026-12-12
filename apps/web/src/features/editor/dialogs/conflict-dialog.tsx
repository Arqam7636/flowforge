import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter } from '@/components/ui/dialog';

/**
 * Shown when the server rejects a save because someone else changed the draft. Local edits are
 * kept until the user decides; nothing is overwritten silently.
 */
export function ConflictDialog({
  open,
  onReload,
  onOverwrite,
  busy,
}: {
  open: boolean;
  onReload: () => void;
  onOverwrite: () => void;
  busy: boolean;
}) {
  return (
    <Dialog open={open}>
      <DialogContent
        title="This draft changed elsewhere"
        description="Another person or tab saved a newer revision while you were editing."
        size="sm"
        onEscapeKeyDown={(e) => e.preventDefault()}
        onPointerDownOutside={(e) => e.preventDefault()}
      >
        <div className="flex flex-col gap-2 text-[13px]">
          <p>Autosave is paused. Choose which version to keep:</p>
          <ul className="list-disc pl-5 text-muted-foreground">
            <li>
              <span className="text-foreground">Load theirs</span> discards your unsaved changes and
              loads the latest saved draft.
            </li>
            <li>
              <span className="text-foreground">Keep mine</span> saves your version on top of
              theirs. Their changes are replaced.
            </li>
          </ul>
        </div>
        <DialogFooter>
          <Button onClick={onReload} disabled={busy}>
            Load theirs
          </Button>
          <Button variant="primary" onClick={onOverwrite} disabled={busy}>
            Keep mine
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

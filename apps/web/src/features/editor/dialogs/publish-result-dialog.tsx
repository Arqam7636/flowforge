import { AlertTriangle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { CopyButton } from '@/components/ui/copy-button';
import { Dialog, DialogContent, DialogFooter } from '@/components/ui/dialog';
import type { Schemas } from '@/lib/api';

export function PublishResultDialog({
  result,
  onClose,
}: {
  result: Schemas['PublishResponse'] | null;
  onClose: () => void;
}) {
  const webhook = result?.webhook;
  const url = webhook ? new URL(webhook.url, window.location.origin).toString() : '';
  return (
    <Dialog open={!!result} onOpenChange={(o) => !o && onClose()}>
      <DialogContent
        title={`Published version ${result?.version.version ?? ''}`}
        description="The version is immutable. Executions started from now on use it unless you pick another."
        size="md"
      >
        {webhook ? (
          <div className="flex flex-col gap-3 text-[13px]">
            <p>A webhook endpoint was created for this workflow.</p>
            <div>
              <p className="mb-1 font-medium">Endpoint URL</p>
              <div className="flex items-center gap-1 rounded-sm border border-border bg-surface-2 px-2 py-1">
                <code className="min-w-0 flex-1 truncate font-mono text-xs">{url}</code>
                <CopyButton value={url} label="Copy URL" />
              </div>
            </div>
            <div>
              <p className="mb-1 font-medium">Signing secret</p>
              <div className="flex items-center gap-1 rounded-sm border border-border bg-surface-2 px-2 py-1">
                <code className="min-w-0 flex-1 truncate font-mono text-xs">{webhook.secret}</code>
                <CopyButton value={webhook.secret} label="Copy secret" />
              </div>
              <p className="mt-2 flex items-start gap-1.5 rounded-sm bg-warning-soft px-2.5 py-2 text-xs text-warning">
                <AlertTriangle className="mt-px size-3.5 shrink-0" aria-hidden />
                Copy the secret now. It is not shown again; rotate it on the Webhooks page if you
                lose it.
              </p>
            </div>
          </div>
        ) : (
          <p className="text-[13px]">Use Run to start an execution of this version.</p>
        )}
        <DialogFooter>
          <Button variant="primary" onClick={onClose}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, KeyRound, Webhook } from 'lucide-react';
import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm';
import { CopyButton } from '@/components/ui/copy-button';
import { Dialog, DialogContent, DialogFooter } from '@/components/ui/dialog';
import { JsonView } from '@/components/ui/json-view';
import { PageBody, PageHeader, Panel } from '@/components/ui/page';
import { Switch } from '@/components/ui/switch';
import { EmptyState, ErrorState, LoadingRows } from '@/components/ui/states';
import { useCan } from '@/features/auth/session';
import { api, errorMessage, unwrap, type Schemas } from '@/lib/api';
import { formatDateTime, formatRelative } from '@/lib/format';
import { qk } from '@/lib/query-keys';
import { signingExample } from './signing';

type Endpoint = Schemas['WebhookEndpoint'];
const absolute = (url: string) => new URL(url, window.location.origin).toString();

export function WebhooksPage() {
  const { workspaceId = '' } = useParams();
  const canManage = useCan(workspaceId, 'webhooks.manage');
  const qc = useQueryClient();
  const [rotating, setRotating] = useState<Endpoint | null>(null);
  const [revealed, setRevealed] = useState<Schemas['RotatedWebhookSecret'] | null>(null);
  const list = useQuery({
    queryKey: qk.webhooks(workspaceId),
    queryFn: ({ signal }) =>
      unwrap(
        api.GET('/workspaces/{workspaceId}/webhooks', {
          params: { path: { workspaceId } },
          signal,
        }),
      ),
  });
  const update = useMutation({
    mutationFn: ({ ep, enabled }: { ep: Endpoint; enabled: boolean }) =>
      unwrap(
        api.PATCH('/workspaces/{workspaceId}/webhooks/{webhookId}', {
          params: { path: { workspaceId, webhookId: ep.id } },
          body: { enabled },
        }),
      ),
    onSuccess: (ep) => {
      void qc.invalidateQueries({ queryKey: qk.webhooks(workspaceId) });
      toast.success(`${ep.workflowName}: webhook ${ep.enabled ? 'enabled' : 'disabled'}`);
    },
    onError: (err) => toast.error(errorMessage(err)),
  });
  const rotate = useMutation({
    mutationFn: (ep: Endpoint) =>
      unwrap(
        api.POST('/workspaces/{workspaceId}/webhooks/{webhookId}/rotate-secret', {
          params: { path: { workspaceId, webhookId: ep.id } },
        }),
      ),
    onSuccess: (r) => {
      void qc.invalidateQueries({ queryKey: qk.webhooks(workspaceId) });
      setRevealed(r);
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  return (
    <>
      <PageHeader
        title="Webhooks"
        description="Endpoints created by publishing workflows with a webhook trigger. Requests must be signed with the endpoint secret."
      />
      <PageBody className="flex flex-col gap-4">
        {list.isPending ? (
          <LoadingRows rows={3} />
        ) : list.isError ? (
          <ErrorState error={list.error} onRetry={() => void list.refetch()} />
        ) : list.data.items.length === 0 ? (
          <Panel>
            <EmptyState
              icon={<Webhook />}
              title="No webhook endpoints"
              description="Add a Webhook Trigger to a workflow and publish it. The endpoint URL and its signing secret are shown once at that point."
            />
          </Panel>
        ) : (
          list.data.items.map((ep) => (
            <Panel
              key={ep.id}
              title={
                <Link
                  to={`/w/${workspaceId}/workflows/${ep.workflowId}`}
                  className="hover:underline"
                >
                  {ep.workflowName}
                </Link>
              }
              actions={
                <div className="flex items-center gap-3">
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">
                    {ep.enabled ? 'Receiving' : 'Disabled'}
                    <Switch
                      aria-label={`Webhook for ${ep.workflowName} enabled`}
                      checked={ep.enabled}
                      disabled={!canManage || update.isPending}
                      onCheckedChange={(enabled) => update.mutate({ ep, enabled })}
                    />
                  </label>
                  {canManage ? (
                    <Button size="sm" onClick={() => setRotating(ep)}>
                      <KeyRound /> Rotate secret
                    </Button>
                  ) : null}
                </div>
              }
              bodyClassName="flex flex-col gap-3 p-4 text-[13px]"
            >
              <div className="flex items-center gap-1 rounded-sm border border-border bg-surface-2 px-2 py-1">
                <span className="font-mono text-xs text-muted-foreground">POST</span>
                <code className="min-w-0 flex-1 truncate font-mono text-xs">
                  {absolute(ep.url)}
                </code>
                <CopyButton value={absolute(ep.url)} label="Copy endpoint URL" />
              </div>
              <p className="text-xs text-muted-foreground">
                Secret version {ep.secretVersion} · created {formatRelative(ep.createdAt)} · last
                request{' '}
                {ep.lastReceivedAt ? (
                  <span title={formatDateTime(ep.lastReceivedAt)}>
                    {formatRelative(ep.lastReceivedAt)}
                  </span>
                ) : (
                  'never'
                )}
              </p>
              <details>
                <summary className="cursor-pointer text-xs text-accent">
                  How to sign a request
                </summary>
                <p className="my-2 text-xs text-muted-foreground">
                  Requests older than 5 minutes, with a wrong signature, or replayed with the same
                  signature or Idempotency-Key are rejected. The response is 202 with the execution
                  id.
                </p>
                <JsonView value={signingExample(absolute(ep.url))} />
              </details>
            </Panel>
          ))
        )}
      </PageBody>
      <ConfirmDialog
        open={!!rotating}
        onOpenChange={(o) => !o && setRotating(null)}
        title="Rotate the signing secret?"
        description="The current secret stops working immediately. Update every sender with the new secret."
        confirmLabel="Rotate secret"
        destructive
        onConfirm={() => rotate.mutateAsync(rotating!)}
      />
      <Dialog open={!!revealed} onOpenChange={(o) => !o && setRevealed(null)}>
        <DialogContent title="New signing secret" size="md">
          <div className="flex flex-col gap-3 text-[13px]">
            <div className="flex items-center gap-1 rounded-sm border border-border bg-surface-2 px-2 py-1">
              <code className="min-w-0 flex-1 truncate font-mono text-xs">{revealed?.secret}</code>
              <CopyButton value={revealed?.secret ?? ''} label="Copy secret" />
            </div>
            <p className="flex items-start gap-1.5 rounded-sm bg-warning-soft px-2.5 py-2 text-xs text-warning">
              <AlertTriangle className="mt-px size-3.5 shrink-0" aria-hidden /> Copy it now. It is
              not shown again.
            </p>
          </div>
          <DialogFooter>
            <Button variant="primary" onClick={() => setRevealed(null)}>
              I stored the secret
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

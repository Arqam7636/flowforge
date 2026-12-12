import { zodResolver } from '@hookform/resolvers/zod';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Mail, MoreHorizontal, ScrollText, UserPlus } from 'lucide-react';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { z } from '@/lib/zod';
import { assignableRoles, type Role } from '@flowforge/contracts';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm';
import { CopyButton } from '@/components/ui/copy-button';
import { Dialog, DialogContent, DialogFooter } from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Input, NativeSelect } from '@/components/ui/input';
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@/components/ui/menu';
import { PageBody, PageHeader, Panel } from '@/components/ui/page';
import { EmptyState, ErrorState, LoadingRows } from '@/components/ui/states';
import { Table, TD, TH, THead, TR } from '@/components/ui/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { FormError } from '@/features/auth/auth-layout';
import { useCan, useMembership, useSession } from '@/features/auth/session';
import { api, errorMessage, unwrap, type Schemas } from '@/lib/api';
import { formatDateTime, formatRelative } from '@/lib/format';
import { qk } from '@/lib/query-keys';

const ROLE_LABEL: Record<Role, string> = {
  owner: 'Owner',
  admin: 'Admin',
  developer: 'Developer',
  viewer: 'Viewer',
};
const ROLE_HELP: Record<Role, string> = {
  owner: 'Everything, including transferring ownership.',
  admin: 'Members, credentials, workflows and audit log.',
  developer: 'Build, publish, run and cancel workflows.',
  viewer: 'Read-only access to workflows and execution status.',
};

function GeneralTab({ workspaceId }: { workspaceId: string }) {
  const qc = useQueryClient();
  const canUpdate = useCan(workspaceId, 'workspace.update');
  const ws = useQuery({
    queryKey: qk.workspace(workspaceId),
    queryFn: ({ signal }) =>
      unwrap(api.GET('/workspaces/{workspaceId}', { params: { path: { workspaceId } }, signal })),
  });
  const schema = z.object({
    name: z.string().trim().min(1, 'Enter a name.').max(100),
    maxConcurrentExecutions: z.coerce.number().int().min(1).max(10000),
  });
  const form = useForm<z.input<typeof schema>, unknown, z.output<typeof schema>>({
    resolver: zodResolver(schema),
    values: ws.data
      ? { name: ws.data.name, maxConcurrentExecutions: ws.data.maxConcurrentExecutions }
      : undefined,
  });
  const save = useMutation({
    mutationFn: (body: z.output<typeof schema>) =>
      unwrap(api.PATCH('/workspaces/{workspaceId}', { params: { path: { workspaceId } }, body })),
    onSuccess: (w) => {
      qc.setQueryData(qk.workspace(workspaceId), w);
      void qc.invalidateQueries({ queryKey: qk.me });
      toast.success('Workspace updated');
    },
  });
  if (ws.isPending) return <LoadingRows rows={3} />;
  if (ws.isError) return <ErrorState error={ws.error} onRetry={() => void ws.refetch()} />;
  return (
    <Panel title="Workspace" bodyClassName="p-4">
      <form
        noValidate
        onSubmit={form.handleSubmit((v) => save.mutate(v))}
        className="flex max-w-lg flex-col gap-4"
      >
        <FormError message={save.isError ? errorMessage(save.error) : null} />
        <Field id="ws-name" label="Name" error={form.formState.errors.name?.message}>
          <Input id="ws-name" readOnly={!canUpdate} {...form.register('name')} />
        </Field>
        <Field id="ws-slug" label="Slug" hint="Stable identifier; cannot be changed.">
          <Input id="ws-slug" readOnly value={ws.data.slug} className="font-mono text-xs" />
        </Field>
        <Field
          id="ws-conc"
          label="Concurrent executions"
          hint="Running executions above this limit wait in the queue. Enforced across all workers."
          error={form.formState.errors.maxConcurrentExecutions?.message}
        >
          <Input
            id="ws-conc"
            type="number"
            min={1}
            max={10000}
            readOnly={!canUpdate}
            {...form.register('maxConcurrentExecutions')}
          />
        </Field>
        <p className="text-xs text-muted-foreground">
          {ws.data.memberCount} member{ws.data.memberCount === 1 ? '' : 's'} · created{' '}
          {formatDateTime(ws.data.createdAt)}
          {ws.data.isDemo ? ' · demo workspace with restricted features' : ''}
        </p>
        {canUpdate ? (
          <Button
            type="submit"
            variant="primary"
            className="self-start"
            disabled={!form.formState.isDirty || save.isPending}
          >
            Save changes
          </Button>
        ) : null}
      </form>
    </Panel>
  );
}

function MembersTab({ workspaceId }: { workspaceId: string }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { data: me } = useSession();
  const membership = useMembership(workspaceId);
  const canManage = useCan(workspaceId, 'members.manage');
  const [removing, setRemoving] = useState<Schemas['Member'] | null>(null);
  const [transferring, setTransferring] = useState<Schemas['Member'] | null>(null);
  const members = useQuery({
    queryKey: qk.members(workspaceId),
    queryFn: ({ signal }) =>
      unwrap(
        api.GET('/workspaces/{workspaceId}/members', { params: { path: { workspaceId } }, signal }),
      ),
  });
  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: qk.members(workspaceId) });
    void qc.invalidateQueries({ queryKey: qk.me });
  };
  const changeRole = useMutation({
    mutationFn: ({ userId, role }: { userId: string; role: 'admin' | 'developer' | 'viewer' }) =>
      unwrap(
        api.PATCH('/workspaces/{workspaceId}/members/{userId}', {
          params: { path: { workspaceId, userId } },
          body: { role },
        }),
      ),
    onSuccess: (m) => {
      invalidate();
      toast.success(`${m.displayName} is now ${ROLE_LABEL[m.role].toLowerCase()}`);
    },
    onError: (err) => toast.error(errorMessage(err)),
  });
  const remove = useMutation({
    mutationFn: (userId: string) =>
      unwrap(
        api.DELETE('/workspaces/{workspaceId}/members/{userId}', {
          params: { path: { workspaceId, userId } },
        }),
      ),
    onSuccess: (_d, userId) => {
      invalidate();
      if (userId === me?.user.id) navigate('/', { replace: true });
    },
    onError: (err) => toast.error(errorMessage(err)),
  });
  const transfer = useMutation({
    mutationFn: (userId: string) =>
      unwrap(
        api.POST('/workspaces/{workspaceId}/transfer-ownership', {
          params: { path: { workspaceId } },
          body: { userId },
        }),
      ),
    onSuccess: () => {
      invalidate();
      toast.success('Ownership transferred. You are now an admin.');
    },
    onError: (err) => toast.error(errorMessage(err)),
  });
  const grantable = membership ? assignableRoles(membership.role) : [];

  if (members.isPending) return <LoadingRows rows={4} />;
  if (members.isError)
    return <ErrorState error={members.error} onRetry={() => void members.refetch()} />;
  return (
    <Panel title="Members">
      <Table>
        <THead>
          <tr>
            <TH>Person</TH>
            <TH>Role</TH>
            <TH>Joined</TH>
            <TH className="w-10">
              <span className="sr-only">Actions</span>
            </TH>
          </tr>
        </THead>
        <tbody>
          {members.data.items.map((m) => {
            const isMe = m.userId === me?.user.id;
            const editable = canManage && !isMe && m.role !== 'owner' && grantable.includes(m.role);
            return (
              <TR key={m.userId}>
                <TD>
                  <span className="font-medium">{m.displayName}</span>
                  {isMe ? (
                    <span className="ml-1.5 text-xs text-muted-foreground">(you)</span>
                  ) : null}
                  <span className="block text-xs text-muted-foreground">{m.email}</span>
                </TD>
                <TD>
                  {editable ? (
                    <NativeSelect
                      aria-label={`Role of ${m.displayName}`}
                      className="h-7 w-36 text-xs"
                      value={m.role}
                      onChange={(e) =>
                        changeRole.mutate({
                          userId: m.userId,
                          role: e.target.value as 'admin' | 'developer' | 'viewer',
                        })
                      }
                    >
                      {grantable.map((r) => (
                        <option key={r} value={r}>
                          {ROLE_LABEL[r]}
                        </option>
                      ))}
                    </NativeSelect>
                  ) : (
                    <Badge
                      tone={m.role === 'owner' ? 'accent' : 'neutral'}
                      title={ROLE_HELP[m.role]}
                    >
                      {ROLE_LABEL[m.role]}
                    </Badge>
                  )}
                </TD>
                <TD className="text-muted-foreground" title={formatDateTime(m.joinedAt)}>
                  {formatRelative(m.joinedAt)}
                </TD>
                <TD>
                  {editable ||
                  (isMe && m.role !== 'owner') ||
                  (membership?.role === 'owner' && !isMe) ? (
                    <Menu>
                      <MenuTrigger asChild>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`Actions for ${m.displayName}`}
                        >
                          <MoreHorizontal />
                        </Button>
                      </MenuTrigger>
                      <MenuContent>
                        {membership?.role === 'owner' && !isMe ? (
                          <MenuItem onSelect={() => setTransferring(m)}>Make owner</MenuItem>
                        ) : null}
                        {membership?.role === 'owner' && !isMe ? <MenuSeparator /> : null}
                        {editable || (isMe && m.role !== 'owner') ? (
                          <MenuItem destructive onSelect={() => setRemoving(m)}>
                            {isMe ? 'Leave workspace' : 'Remove from workspace'}
                          </MenuItem>
                        ) : null}
                      </MenuContent>
                    </Menu>
                  ) : null}
                </TD>
              </TR>
            );
          })}
        </tbody>
      </Table>
      <ConfirmDialog
        open={!!removing}
        onOpenChange={(o) => !o && setRemoving(null)}
        title={
          removing?.userId === me?.user.id
            ? 'Leave this workspace?'
            : `Remove ${removing?.displayName ?? ''}?`
        }
        description="Access ends immediately, including open sessions in this workspace. Their workflows and executions stay."
        confirmLabel={removing?.userId === me?.user.id ? 'Leave workspace' : 'Remove member'}
        destructive
        onConfirm={() => remove.mutateAsync(removing!.userId)}
      />
      <ConfirmDialog
        open={!!transferring}
        onOpenChange={(o) => !o && setTransferring(null)}
        title={`Make ${transferring?.displayName ?? ''} the owner?`}
        description="A workspace has one owner. You become an admin and cannot undo this yourself."
        confirmLabel="Transfer ownership"
        destructive
        onConfirm={() => transfer.mutateAsync(transferring!.userId)}
      />
    </Panel>
  );
}

function InvitationsTab({ workspaceId }: { workspaceId: string }) {
  const qc = useQueryClient();
  const membership = useMembership(workspaceId);
  const [inviting, setInviting] = useState(false);
  const [created, setCreated] = useState<Schemas['CreatedInvitation'] | null>(null);
  const invitations = useQuery({
    queryKey: qk.invitations(workspaceId),
    queryFn: ({ signal }) =>
      unwrap(
        api.GET('/workspaces/{workspaceId}/invitations', {
          params: { path: { workspaceId } },
          signal,
        }),
      ),
  });
  const schema = z.object({
    email: z.email('Enter a valid email address.'),
    role: z.enum(['admin', 'developer', 'viewer']),
  });
  const form = useForm<z.infer<typeof schema>>({
    resolver: zodResolver(schema),
    defaultValues: { email: '', role: 'developer' },
  });
  const invite = useMutation({
    mutationFn: (body: z.infer<typeof schema>) =>
      unwrap(
        api.POST('/workspaces/{workspaceId}/invitations', {
          params: { path: { workspaceId } },
          body,
        }),
      ),
    onSuccess: (inv) => {
      void qc.invalidateQueries({ queryKey: qk.invitations(workspaceId) });
      setInviting(false);
      form.reset();
      setCreated(inv);
    },
  });
  const revoke = useMutation({
    mutationFn: (invitationId: string) =>
      unwrap(
        api.DELETE('/workspaces/{workspaceId}/invitations/{invitationId}', {
          params: { path: { workspaceId, invitationId } },
        }),
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.invitations(workspaceId) });
      toast.success('Invitation revoked');
    },
    onError: (err) => toast.error(errorMessage(err)),
  });
  const grantable = membership ? assignableRoles(membership.role) : [];
  const acceptUrl = created ? new URL(created.acceptUrl, window.location.origin).toString() : '';
  return (
    <Panel
      title="Pending invitations"
      actions={
        <Button size="sm" variant="primary" onClick={() => setInviting(true)}>
          <UserPlus /> Invite
        </Button>
      }
    >
      {invitations.isPending ? (
        <LoadingRows rows={3} />
      ) : invitations.isError ? (
        <ErrorState error={invitations.error} onRetry={() => void invitations.refetch()} />
      ) : invitations.data.items.length === 0 ? (
        <EmptyState
          icon={<Mail />}
          title="No pending invitations"
          description="Invite teammates by email. They join with the role you choose once they accept."
        />
      ) : (
        <Table>
          <THead>
            <tr>
              <TH>Email</TH>
              <TH>Role</TH>
              <TH>Invited</TH>
              <TH>Expires</TH>
              <TH className="w-24">
                <span className="sr-only">Actions</span>
              </TH>
            </tr>
          </THead>
          <tbody>
            {invitations.data.items.map((i) => (
              <TR key={i.id}>
                <TD>{i.email}</TD>
                <TD>{ROLE_LABEL[i.role]}</TD>
                <TD className="text-muted-foreground">
                  {formatRelative(i.createdAt)}
                  {i.invitedBy ? <span className="block text-xs">by {i.invitedBy}</span> : null}
                </TD>
                <TD className="text-muted-foreground" title={formatDateTime(i.expiresAt)}>
                  {formatRelative(i.expiresAt)}
                </TD>
                <TD>
                  <Button size="sm" variant="danger-outline" onClick={() => revoke.mutate(i.id)}>
                    Revoke
                  </Button>
                </TD>
              </TR>
            ))}
          </tbody>
        </Table>
      )}
      <Dialog open={inviting} onOpenChange={setInviting}>
        <DialogContent
          title="Invite to workspace"
          description="An email with a single-use link is sent. The link expires."
          size="sm"
        >
          <form
            noValidate
            onSubmit={form.handleSubmit((v) => invite.mutate(v))}
            className="flex flex-col gap-4"
          >
            <FormError message={invite.isError ? errorMessage(invite.error) : null} />
            <Field id="inv-email" label="Email" error={form.formState.errors.email?.message}>
              <Input id="inv-email" type="email" autoFocus {...form.register('email')} />
            </Field>
            <Field id="inv-role" label="Role">
              <NativeSelect id="inv-role" {...form.register('role')}>
                {grantable.map((r) => (
                  <option key={r} value={r}>
                    {ROLE_LABEL[r]} — {ROLE_HELP[r]}
                  </option>
                ))}
              </NativeSelect>
            </Field>
            <DialogFooter>
              <Button onClick={() => setInviting(false)}>Cancel</Button>
              <Button type="submit" variant="primary" disabled={invite.isPending}>
                Send invitation
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <Dialog open={!!created} onOpenChange={(o) => !o && setCreated(null)}>
        <DialogContent title={`Invitation sent to ${created?.invitation.email ?? ''}`} size="md">
          <div className="flex flex-col gap-2 text-[13px]">
            <p>
              You can also share this link directly. Anyone signed in with that email address can
              accept it once.
            </p>
            <div className="flex items-center gap-1 rounded-sm border border-border bg-surface-2 px-2 py-1">
              <code className="min-w-0 flex-1 truncate font-mono text-xs">{acceptUrl}</code>
              <CopyButton value={acceptUrl} label="Copy invitation link" />
            </div>
            <p className="flex items-start gap-1.5 text-xs text-warning">
              <AlertTriangle className="mt-px size-3.5 shrink-0" aria-hidden /> The link is shown
              only now.
            </p>
          </div>
          <DialogFooter>
            <Button variant="primary" onClick={() => setCreated(null)}>
              Done
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Panel>
  );
}

function AuditTab({ workspaceId }: { workspaceId: string }) {
  const [action, setAction] = useState('');
  const audit = useInfiniteQuery({
    queryKey: qk.audit(workspaceId, { action }),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      unwrap(
        api.GET('/workspaces/{workspaceId}/audit-logs', {
          params: {
            path: { workspaceId },
            query: { cursor: pageParam, limit: 50, action: action || undefined },
          },
          signal,
        }),
      ),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const items = audit.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Panel
      title="Audit log"
      actions={
        <Input
          aria-label="Filter by action"
          placeholder="Filter by action, e.g. workflow.published"
          className="h-7 w-72 text-xs"
          value={action}
          onChange={(e) => setAction(e.target.value.trim())}
        />
      }
    >
      {audit.isPending ? (
        <LoadingRows rows={6} />
      ) : audit.isError ? (
        <ErrorState error={audit.error} onRetry={() => void audit.refetch()} />
      ) : items.length === 0 ? (
        <EmptyState
          icon={<ScrollText />}
          title="No audit entries"
          description={
            action
              ? 'Nothing matches this action filter.'
              : 'Security-relevant changes in this workspace appear here.'
          }
        />
      ) : (
        <>
          <Table>
            <THead>
              <tr>
                <TH>When</TH>
                <TH>Actor</TH>
                <TH>Action</TH>
                <TH>Target</TH>
                <TH>Details</TH>
              </tr>
            </THead>
            <tbody>
              {items.map((a) => (
                <TR key={a.id}>
                  <TD
                    className="whitespace-nowrap text-muted-foreground"
                    title={formatDateTime(a.createdAt)}
                  >
                    {formatDateTime(a.createdAt)}
                  </TD>
                  <TD>
                    {a.actor ? (
                      a.actor.displayName
                    ) : (
                      <span className="capitalize text-muted-foreground">{a.actorType}</span>
                    )}
                    {a.ipAddress ? (
                      <span className="block font-mono text-[11px] text-muted-foreground">
                        {a.ipAddress}
                      </span>
                    ) : null}
                  </TD>
                  <TD className="font-mono text-xs">{a.action}</TD>
                  <TD className="text-xs text-muted-foreground">
                    {a.targetType ? `${a.targetType}` : '—'}
                    {a.targetId ? <span className="block font-mono">{a.targetId}</span> : null}
                  </TD>
                  <TD
                    className="max-w-xs truncate font-mono text-[11px] text-muted-foreground"
                    title={JSON.stringify(a.metadata)}
                  >
                    {Object.keys(a.metadata).length ? JSON.stringify(a.metadata) : '—'}
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
          {audit.hasNextPage ? (
            <div className="border-t border-border p-2 text-center">
              <Button
                size="sm"
                variant="ghost"
                onClick={() => void audit.fetchNextPage()}
                disabled={audit.isFetchingNextPage}
              >
                Load older entries
              </Button>
            </div>
          ) : null}
        </>
      )}
    </Panel>
  );
}

export function SettingsPage() {
  const { workspaceId = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const canInvite = useCan(workspaceId, 'invitations.manage');
  const canAudit = useCan(workspaceId, 'audit.read');
  const tab = params.get('tab') ?? 'general';
  return (
    <>
      <PageHeader title="Workspace settings" />
      <PageBody>
        <Tabs
          value={tab}
          onValueChange={(t) => setParams(t === 'general' ? {} : { tab: t }, { replace: true })}
        >
          <TabsList className="mb-4">
            <TabsTrigger value="general">General</TabsTrigger>
            <TabsTrigger value="members">Members</TabsTrigger>
            {canInvite ? <TabsTrigger value="invitations">Invitations</TabsTrigger> : null}
            {canAudit ? <TabsTrigger value="audit">Audit log</TabsTrigger> : null}
          </TabsList>
          <TabsContent value="general">
            <GeneralTab workspaceId={workspaceId} />
          </TabsContent>
          <TabsContent value="members">
            <MembersTab workspaceId={workspaceId} />
          </TabsContent>
          {canInvite ? (
            <TabsContent value="invitations">
              <InvitationsTab workspaceId={workspaceId} />
            </TabsContent>
          ) : null}
          {canAudit ? (
            <TabsContent value="audit">
              <AuditTab workspaceId={workspaceId} />
            </TabsContent>
          ) : null}
        </Tabs>
      </PageBody>
    </>
  );
}

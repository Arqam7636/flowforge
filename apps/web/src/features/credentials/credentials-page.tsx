import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { KeyRound, Lock, MoreHorizontal, Plus } from 'lucide-react';
import { useState } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { useParams } from 'react-router';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm';
import { Dialog, DialogContent, DialogFooter } from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Input, NativeSelect } from '@/components/ui/input';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/components/ui/menu';
import { PageBody, PageHeader, Panel } from '@/components/ui/page';
import { Switch } from '@/components/ui/switch';
import { EmptyState, ErrorState, LoadingRows } from '@/components/ui/states';
import { Table, TD, TH, THead, TR } from '@/components/ui/table';
import { FormError } from '@/features/auth/auth-layout';
import { useCan } from '@/features/auth/session';
import { useCredentials } from '@/features/workflows/api';
import { api, errorMessage, unwrap, type Schemas } from '@/lib/api';
import { formatDateTime, formatRelative } from '@/lib/format';
import { qk } from '@/lib/query-keys';
import {
  CREDENTIAL_TYPE_LABEL,
  credentialFormSchema,
  toCredentialData,
  type CredentialFormValues,
  type CredentialType,
} from './credential-form';

type Credential = Schemas['Credential'];

function CredentialDialog({
  open,
  onOpenChange,
  workspaceId,
  credential,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  workspaceId: string;
  credential: Credential | null;
}) {
  const mode = credential ? 'edit' : 'create';
  const qc = useQueryClient();
  const form = useForm<CredentialFormValues>({
    resolver: zodResolver(credentialFormSchema(mode)),
    values: {
      name: credential?.name ?? '',
      type: credential?.type ?? 'http_bearer',
      replaceSecret: !credential,
      token: '',
      key: '',
      username: '',
      password: '',
      host: '',
      port: '587',
      secure: false,
      from: '',
    },
  });
  const type = useWatch({ control: form.control, name: 'type' });
  const replace = useWatch({ control: form.control, name: 'replaceSecret' });
  const secure = useWatch({ control: form.control, name: 'secure' });
  const save = useMutation({
    mutationFn: (v: CredentialFormValues) =>
      credential
        ? unwrap(
            api.PATCH('/workspaces/{workspaceId}/credentials/{credentialId}', {
              params: { path: { workspaceId, credentialId: credential.id } },
              body: { name: v.name, ...(v.replaceSecret ? { data: toCredentialData(v) } : {}) },
            }),
          )
        : unwrap(
            api.POST('/workspaces/{workspaceId}/credentials', {
              params: { path: { workspaceId } },
              body: { name: v.name, data: toCredentialData(v) },
            }),
          ),
    onSuccess: (c) => {
      void qc.invalidateQueries({ queryKey: qk.credentials(workspaceId) });
      toast.success(
        credential
          ? `Updated ${c.name}`
          : `Saved ${c.name}. The secret is encrypted and cannot be viewed again.`,
      );
      onOpenChange(false);
    },
  });
  const e = form.formState.errors;
  const showSecret = mode === 'create' || replace;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={credential ? `Edit ${credential.name}` : 'Add credential'}
        description="Secrets are encrypted at rest and only decrypted by workers when a node needs them. They are never shown again."
        size="md"
      >
        <form
          noValidate
          autoComplete="off"
          onSubmit={form.handleSubmit((v) => save.mutate(v))}
          className="flex flex-col gap-4"
        >
          <FormError message={save.isError ? errorMessage(save.error) : null} />
          <div className="grid grid-cols-2 gap-3">
            <Field id="cred-name" label="Name" error={e.name?.message}>
              <Input id="cred-name" autoFocus {...form.register('name')} />
            </Field>
            <Field
              id="cred-type"
              label="Type"
              hint={credential ? 'The type cannot change.' : undefined}
            >
              <NativeSelect id="cred-type" disabled={!!credential} {...form.register('type')}>
                {(Object.keys(CREDENTIAL_TYPE_LABEL) as CredentialType[]).map((t) => (
                  <option key={t} value={t}>
                    {CREDENTIAL_TYPE_LABEL[t]}
                  </option>
                ))}
              </NativeSelect>
            </Field>
          </div>
          {credential ? (
            <label className="flex items-center justify-between gap-3 rounded-sm border border-border px-3 py-2 text-[13px]">
              <span>
                <span className="font-medium">Replace secret</span>
                <span className="block text-xs text-muted-foreground">
                  Creates version {credential.version + 1}. Leave off to keep the stored secret.
                </span>
              </span>
              <Switch
                checked={replace}
                onCheckedChange={(v) => form.setValue('replaceSecret', v)}
              />
            </label>
          ) : null}
          {showSecret ? (
            <div className="flex flex-col gap-3">
              {type === 'http_bearer' ? (
                <Field id="cred-token" label="Token" error={e.token?.message}>
                  <Input
                    id="cred-token"
                    type="password"
                    autoComplete="off"
                    {...form.register('token')}
                  />
                </Field>
              ) : null}
              {type === 'api_key' ? (
                <Field
                  id="cred-key"
                  label="Key"
                  error={e.key?.message}
                  hint="Choose the header or query parameter on each HTTP node."
                >
                  <Input
                    id="cred-key"
                    type="password"
                    autoComplete="off"
                    {...form.register('key')}
                  />
                </Field>
              ) : null}
              {type === 'http_basic' || type === 'smtp' ? (
                <div className="grid grid-cols-2 gap-3">
                  <Field id="cred-user" label="Username" error={e.username?.message}>
                    <Input id="cred-user" autoComplete="off" {...form.register('username')} />
                  </Field>
                  <Field id="cred-pass" label="Password" error={e.password?.message}>
                    <Input
                      id="cred-pass"
                      type="password"
                      autoComplete="new-password"
                      {...form.register('password')}
                    />
                  </Field>
                </div>
              ) : null}
              {type === 'smtp' ? (
                <>
                  <div className="grid grid-cols-[1fr_100px] gap-3">
                    <Field id="cred-host" label="Host" error={e.host?.message}>
                      <Input id="cred-host" {...form.register('host')} />
                    </Field>
                    <Field id="cred-port" label="Port" error={e.port?.message}>
                      <Input id="cred-port" inputMode="numeric" {...form.register('port')} />
                    </Field>
                  </div>
                  <Field id="cred-from" label="From address" error={e.from?.message}>
                    <Input id="cred-from" type="email" {...form.register('from')} />
                  </Field>
                  <label className="flex items-center gap-2 text-[13px]">
                    <Switch checked={secure} onCheckedChange={(v) => form.setValue('secure', v)} />{' '}
                    Use TLS from the start (port 465)
                  </label>
                </>
              ) : null}
            </div>
          ) : null}
          <DialogFooter>
            <Button onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={save.isPending}>
              {credential ? 'Save changes' : 'Save credential'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function CredentialsPage() {
  const { workspaceId = '' } = useParams();
  const canManage = useCan(workspaceId, 'credentials.manage');
  const list = useCredentials(workspaceId);
  const qc = useQueryClient();
  const [editing, setEditing] = useState<Credential | null | 'new'>(null);
  const [revoking, setRevoking] = useState<Credential | null>(null);
  const revoke = useMutation({
    mutationFn: (c: Credential) =>
      unwrap(
        api.POST('/workspaces/{workspaceId}/credentials/{credentialId}/revoke', {
          params: { path: { workspaceId, credentialId: c.id } },
        }),
      ),
    onSuccess: (c) => {
      void qc.invalidateQueries({ queryKey: qk.credentials(workspaceId) });
      toast.success(`Revoked ${c.name}`);
    },
    onError: (err) => toast.error(errorMessage(err)),
  });

  return (
    <>
      <PageHeader
        title="Credentials"
        description="Secrets used by HTTP and email nodes. Workflows store a reference, never the secret."
        actions={
          canManage ? (
            <Button variant="primary" onClick={() => setEditing('new')}>
              <Plus /> Add credential
            </Button>
          ) : undefined
        }
      />
      <PageBody>
        <Panel>
          {list.isPending ? (
            <LoadingRows rows={4} />
          ) : list.isError ? (
            <ErrorState error={list.error} onRetry={() => void list.refetch()} />
          ) : list.data.items.length === 0 ? (
            <EmptyState
              icon={<KeyRound />}
              title="No credentials yet"
              description="Add a bearer token, API key, basic-auth pair or SMTP login, then select it on a node."
              action={
                canManage ? (
                  <Button variant="primary" onClick={() => setEditing('new')}>
                    <Plus /> Add credential
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <Table>
              <THead>
                <tr>
                  <TH>Name</TH>
                  <TH>Type</TH>
                  <TH>Used by</TH>
                  <TH>Last used</TH>
                  <TH>Updated</TH>
                  <TH className="w-10">
                    <span className="sr-only">Actions</span>
                  </TH>
                </tr>
              </THead>
              <tbody>
                {list.data.items.map((c) => (
                  <TR key={c.id} className={c.revokedAt ? 'opacity-60' : undefined}>
                    <TD>
                      <span className="flex items-center gap-2 font-medium">
                        <Lock className="size-3.5 text-muted-foreground" aria-hidden />
                        {c.name}
                        {c.revokedAt ? <Badge tone="danger">Revoked</Badge> : null}
                      </span>
                      <span className="text-xs text-muted-foreground">version {c.version}</span>
                    </TD>
                    <TD>{CREDENTIAL_TYPE_LABEL[c.type]}</TD>
                    <TD className="text-muted-foreground">
                      {c.usage.workflowCount === 0
                        ? 'No workflows'
                        : `${c.usage.workflowCount} workflow${c.usage.workflowCount === 1 ? '' : 's'}`}
                    </TD>
                    <TD className="text-muted-foreground" title={formatDateTime(c.lastUsedAt)}>
                      {c.lastUsedAt ? formatRelative(c.lastUsedAt) : 'Never'}
                    </TD>
                    <TD className="text-muted-foreground" title={formatDateTime(c.updatedAt)}>
                      {formatRelative(c.updatedAt)}
                      {c.createdBy ? (
                        <span className="block text-xs">created by {c.createdBy.displayName}</span>
                      ) : null}
                    </TD>
                    <TD>
                      {canManage && !c.revokedAt ? (
                        <Menu>
                          <MenuTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label={`Actions for ${c.name}`}
                            >
                              <MoreHorizontal />
                            </Button>
                          </MenuTrigger>
                          <MenuContent>
                            <MenuItem onSelect={() => setEditing(c)}>
                              Edit or replace secret
                            </MenuItem>
                            <MenuItem destructive onSelect={() => setRevoking(c)}>
                              Revoke
                            </MenuItem>
                          </MenuContent>
                        </Menu>
                      ) : null}
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          )}
        </Panel>
      </PageBody>
      <CredentialDialog
        open={editing !== null}
        onOpenChange={(o) => !o && setEditing(null)}
        workspaceId={workspaceId}
        credential={editing === 'new' ? null : editing}
      />
      <ConfirmDialog
        open={!!revoking}
        onOpenChange={(o) => !o && setRevoking(null)}
        title={`Revoke ${revoking?.name ?? ''}?`}
        description={
          revoking?.usage.workflowCount
            ? `${revoking.usage.workflowCount} workflow(s) reference it. Nodes that use it will fail until another credential is selected.`
            : 'Nodes that reference it will fail. This cannot be undone.'
        }
        confirmLabel="Revoke credential"
        destructive
        onConfirm={() => revoke.mutateAsync(revoking!)}
      />
    </>
  );
}

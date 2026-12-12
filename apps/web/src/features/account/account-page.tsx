import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Monitor } from 'lucide-react';
import { useForm } from 'react-hook-form';
import { Link } from 'react-router';
import { toast } from 'sonner';
import { z } from '@/lib/zod';
import { Logo } from '@/components/brand/logo';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { PageBody, PageHeader, Panel } from '@/components/ui/page';
import { ErrorState, LoadingRows } from '@/components/ui/states';
import { FormError } from '@/features/auth/auth-layout';
import { useAcceptSession, useSession } from '@/features/auth/session';
import { api, ApiError, errorMessage, unwrap } from '@/lib/api';
import { formatDateTime, formatRelative } from '@/lib/format';
import { qk } from '@/lib/query-keys';
import { describeUserAgent } from './user-agent';

const passwordSchema = z
  .object({
    currentPassword: z.string().min(1, 'Enter your current password.'),
    newPassword: z.string().min(12, 'Use at least 12 characters.').max(256),
    confirm: z.string(),
  })
  .refine((v) => v.newPassword === v.confirm, {
    path: ['confirm'],
    message: 'The passwords do not match.',
  });

function SessionsPanel() {
  const qc = useQueryClient();
  const sessions = useQuery({
    queryKey: qk.sessions,
    queryFn: ({ signal }) => unwrap(api.GET('/auth/sessions', { signal })),
  });
  const revoke = useMutation({
    mutationFn: (sessionId: string) =>
      unwrap(api.DELETE('/auth/sessions/{sessionId}', { params: { path: { sessionId } } })),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: qk.sessions });
      toast.success('Session signed out');
    },
    onError: (err) => toast.error(errorMessage(err)),
  });
  return (
    <Panel title="Active sessions">
      {sessions.isPending ? (
        <LoadingRows rows={3} />
      ) : sessions.isError ? (
        <ErrorState error={sessions.error} onRetry={() => void sessions.refetch()} />
      ) : (
        <ul className="divide-y divide-border">
          {sessions.data.items.map((s) => (
            <li key={s.id} className="flex items-center gap-3 px-4 py-2.5 text-[13px]">
              <Monitor className="size-4 text-muted-foreground" aria-hidden />
              <div className="min-w-0 flex-1">
                <p className="font-medium">
                  {describeUserAgent(s.userAgent)}{' '}
                  {s.current ? <Badge tone="accent">This session</Badge> : null}
                </p>
                <p className="text-xs text-muted-foreground">
                  {s.ipAddress ?? 'unknown address'} · last active{' '}
                  <span title={formatDateTime(s.lastSeenAt)}>{formatRelative(s.lastSeenAt)}</span> ·
                  expires {formatRelative(s.expiresAt)}
                </p>
              </div>
              {!s.current ? (
                <Button
                  size="sm"
                  variant="danger-outline"
                  onClick={() => revoke.mutate(s.id)}
                  disabled={revoke.isPending}
                >
                  Sign out
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

function PasswordPanel() {
  const accept = useAcceptSession();
  const qc = useQueryClient();
  const form = useForm<z.infer<typeof passwordSchema>>({
    resolver: zodResolver(passwordSchema),
    defaultValues: { currentPassword: '', newPassword: '', confirm: '' },
  });
  const change = useMutation({
    mutationFn: (v: z.infer<typeof passwordSchema>) =>
      unwrap(
        api.POST('/auth/password/change', {
          body: { currentPassword: v.currentPassword, newPassword: v.newPassword },
        }),
      ),
    onSuccess: (me) => {
      accept(me);
      form.reset();
      void qc.invalidateQueries({ queryKey: qk.sessions });
      toast.success('Password changed. Your other sessions were signed out.');
    },
  });
  const e = form.formState.errors;
  return (
    <Panel title="Change password" bodyClassName="p-4">
      <form
        noValidate
        onSubmit={form.handleSubmit((v) => change.mutate(v))}
        className="flex max-w-sm flex-col gap-4"
      >
        <FormError
          message={
            change.isError
              ? change.error instanceof ApiError && change.error.status === 401
                ? 'The current password is incorrect.'
                : errorMessage(change.error)
              : null
          }
        />
        <Field id="pw-current" label="Current password" error={e.currentPassword?.message}>
          <Input
            id="pw-current"
            type="password"
            autoComplete="current-password"
            {...form.register('currentPassword')}
          />
        </Field>
        <Field
          id="pw-new"
          label="New password"
          hint="At least 12 characters."
          error={e.newPassword?.message}
        >
          <Input
            id="pw-new"
            type="password"
            autoComplete="new-password"
            {...form.register('newPassword')}
          />
        </Field>
        <Field id="pw-confirm" label="Repeat new password" error={e.confirm?.message}>
          <Input
            id="pw-confirm"
            type="password"
            autoComplete="new-password"
            {...form.register('confirm')}
          />
        </Field>
        <Button type="submit" variant="primary" className="self-start" disabled={change.isPending}>
          Change password
        </Button>
      </form>
    </Panel>
  );
}

export function AccountPage() {
  const { data: me } = useSession();
  return (
    <div className="min-h-dvh bg-background">
      <div className="flex h-12 items-center gap-3 border-b border-border bg-surface px-4">
        <Link
          to="/"
          className="inline-flex items-center gap-1 text-[13px] text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="size-4" aria-hidden /> Back to workspace
        </Link>
        <span className="ml-auto">
          <Logo />
        </span>
      </div>
      <main id="main">
        <PageHeader
          title="Account"
          description={me ? `${me.user.displayName} · ${me.user.email}` : undefined}
        />
        <PageBody className="flex max-w-3xl flex-col gap-5">
          <SessionsPanel />
          <PasswordPanel />
        </PageBody>
      </main>
    </div>
  );
}

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { Button } from '@/components/ui/button';
import { api, ApiError, errorMessage, unwrap } from '@/lib/api';
import { qk } from '@/lib/query-keys';
import { AuthLayout, FormError } from './auth-layout';
import { useSession } from './session';

export function AcceptInvitationPage() {
  const [params] = useSearchParams();
  const token = params.get('token') ?? '';
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { data: me } = useSession();
  const accept = useMutation({
    mutationFn: () => unwrap(api.POST('/invitations/accept', { body: { token } })),
    onSuccess: async (ws) => {
      await qc.invalidateQueries({ queryKey: qk.me });
      navigate(`/w/${ws.id}`, { replace: true });
    },
  });
  const message = accept.isError
    ? accept.error instanceof ApiError && accept.error.status === 409
      ? 'This invitation was sent to a different email address, or you are already a member.'
      : accept.error instanceof ApiError && accept.error.status === 404
        ? 'This invitation is invalid, expired or was revoked. Ask for a new one.'
        : errorMessage(accept.error)
    : null;
  return (
    <AuthLayout
      title="Join a workspace"
      subtitle={me ? `Signed in as ${me.user.email}` : undefined}
      footer={
        <Link className="text-accent hover:underline" to="/">
          Go to your workspaces
        </Link>
      }
    >
      {!token ? (
        <p className="text-[13px]">This page needs the link from your invitation email.</p>
      ) : (
        <div className="flex flex-col gap-4">
          <FormError message={message} />
          <p className="text-[13px]">
            Accepting adds you to the workspace with the role chosen by the person who invited you.
          </p>
          <Button
            variant="primary"
            className="self-end"
            disabled={accept.isPending}
            onClick={() => accept.mutate()}
          >
            Accept invitation
          </Button>
        </div>
      )}
    </AuthLayout>
  );
}

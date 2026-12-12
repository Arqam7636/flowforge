import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { useNavigate } from 'react-router';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter } from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { NativeSelect, Textarea } from '@/components/ui/input';
import { FormError } from '@/features/auth/auth-layout';
import { useVersions } from '@/features/workflows/api';
import { api, ApiError, errorMessage, unwrap } from '@/lib/api';
import { qk } from '@/lib/query-keys';

export function RunDialog({
  open,
  onOpenChange,
  workspaceId,
  workflowId,
  latestVersion,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  workspaceId: string;
  workflowId: string;
  latestVersion: number | null;
}) {
  const ids = { input: useId(), version: useId() };
  const [text, setText] = useState('{\n  \n}');
  const [version, setVersion] = useState<string>('latest');
  const [parseError, setParseError] = useState<string | null>(null);
  const versions = useVersions(workspaceId, workflowId, open);
  const navigate = useNavigate();
  const qc = useQueryClient();
  // One idempotency key per dialog submission so a double click cannot start two executions.
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const run = useMutation({
    mutationFn: (input: unknown) =>
      unwrap(
        api.POST('/workspaces/{workspaceId}/workflows/{workflowId}/executions', {
          params: {
            path: { workspaceId, workflowId },
            header: { 'Idempotency-Key': idempotencyKey },
          },
          body: { input, ...(version === 'latest' ? {} : { version: Number(version) }) },
        }),
      ),
    onSuccess: (execution) => {
      void qc.invalidateQueries({ queryKey: qk.executions(workspaceId) });
      setIdempotencyKey(crypto.randomUUID());
      onOpenChange(false);
      navigate(`/w/${workspaceId}/executions/${execution.id}`);
    },
  });
  const submit = () => {
    try {
      const input: unknown = text.trim() ? JSON.parse(text) : {};
      setParseError(null);
      run.mutate(input);
    } catch (err) {
      setParseError(err instanceof Error ? err.message : 'Invalid JSON');
    }
  };
  const noVersion = latestVersion === null;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="Run workflow"
        description="Starts a new execution of a published version. Unpublished draft changes are not included."
        size="md"
      >
        {noVersion ? (
          <p className="text-[13px]">
            Publish the workflow first. Executions always run an immutable published version.
          </p>
        ) : (
          <div className="flex flex-col gap-4">
            <FormError
              message={
                run.isError
                  ? run.error instanceof ApiError && run.error.status === 413
                    ? 'The input is larger than the server allows.'
                    : errorMessage(run.error)
                  : null
              }
            />
            <Field id={ids.version} label="Version">
              <NativeSelect
                id={ids.version}
                value={version}
                onChange={(e) => setVersion(e.target.value)}
              >
                <option value="latest">Latest (v{latestVersion})</option>
                {versions.data?.items.map((v) => (
                  <option key={v.id} value={v.version}>
                    v{v.version}
                  </option>
                ))}
              </NativeSelect>
            </Field>
            <Field
              id={ids.input}
              label="Input (JSON)"
              hint="Available to nodes as $trigger.body."
              error={parseError ?? undefined}
            >
              <Textarea
                id={ids.input}
                rows={8}
                className="font-mono text-xs"
                spellCheck={false}
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
            </Field>
          </div>
        )}
        <DialogFooter>
          <Button onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button variant="primary" disabled={noVersion || run.isPending} onClick={submit}>
            {run.isPending ? 'Starting…' : 'Run'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

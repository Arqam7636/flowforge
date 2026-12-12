import { useMutation, useQueryClient } from '@tanstack/react-query';
import { FileJson } from 'lucide-react';
import { useId, useState } from 'react';
import { useNavigate } from 'react-router';
import { validateWorkflow, type ValidationIssue } from '@flowforge/workflow-schema';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter } from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { FormError } from '@/features/auth/auth-layout';
import { api, errorMessage, unwrap, type Schemas } from '@/lib/api';
import { qk } from '@/lib/query-keys';

export const MAX_IMPORT_BYTES = 1024 * 1024;

export type ParsedImport =
  | { ok: true; document: Schemas['WorkflowExport']; issues: ValidationIssue[] }
  | { ok: false; error: string };

/** Parses and checks an export document locally before it is sent to the server. */
export function parseImport(text: string): ParsedImport {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return { ok: false, error: 'The file is not valid JSON.' };
  }
  if (typeof doc !== 'object' || doc === null)
    return { ok: false, error: 'The file is not a FlowForge export.' };
  const d = doc as Record<string, unknown>;
  if (d.format !== 'flowforge.workflow' || d.exportVersion !== 1) {
    return {
      ok: false,
      error:
        'This is not a FlowForge workflow export (expected format "flowforge.workflow", exportVersion 1).',
    };
  }
  if (typeof d.name !== 'string' || !d.name.trim())
    return { ok: false, error: 'The export has no workflow name.' };
  if (typeof d.definition !== 'object' || d.definition === null)
    return { ok: false, error: 'The export has no definition.' };
  const result = validateWorkflow(d.definition);
  return { ok: true, document: doc as Schemas['WorkflowExport'], issues: result.errors };
}

export function ImportDialog({
  open,
  onOpenChange,
  workspaceId,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  workspaceId: string;
}) {
  const fileId = useId();
  const nameId = useId();
  const [parsed, setParsed] = useState<ParsedImport | null>(null);
  const [name, setName] = useState('');
  const qc = useQueryClient();
  const navigate = useNavigate();
  const importMutation = useMutation({
    mutationFn: (document: Schemas['WorkflowExport']) =>
      unwrap(
        api.POST('/workspaces/{workspaceId}/workflows/import', {
          params: { path: { workspaceId } },
          body: { document, ...(name.trim() ? { name: name.trim() } : {}) },
        }),
      ),
    onSuccess: (wf) => {
      void qc.invalidateQueries({ queryKey: [...qk.workflows(workspaceId), 'list'] });
      onOpenChange(false);
      setParsed(null);
      navigate(`/w/${workspaceId}/workflows/${wf.id}`);
    },
  });

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > MAX_IMPORT_BYTES) {
      setParsed({ ok: false, error: 'The file is larger than 1 MiB.' });
      return;
    }
    const result = parseImport(await file.text());
    setParsed(result);
    if (result.ok) setName(result.document.name);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) setParsed(null);
      }}
    >
      <DialogContent
        title="Import workflow"
        description="Import a JSON file exported from FlowForge. It becomes a new draft; nothing runs."
        size="md"
      >
        <div className="flex flex-col gap-4">
          <Field id={fileId} label="Export file (.json)">
            <Input
              id={fileId}
              type="file"
              accept="application/json,.json"
              className="h-auto py-1.5"
              onChange={(e) => void onFile(e.target.files?.[0])}
            />
          </Field>
          {parsed && !parsed.ok ? <FormError message={parsed.error} /> : null}
          {parsed?.ok ? (
            <>
              <div className="flex items-start gap-2 rounded-sm border border-border bg-surface-2/60 p-3 text-[13px]">
                <FileJson className="mt-0.5 size-4 text-muted-foreground" aria-hidden />
                <div>
                  <p className="font-medium">{parsed.document.name}</p>
                  <p className="text-muted-foreground">
                    {parsed.document.definition.nodes.length} nodes,{' '}
                    {parsed.document.definition.edges.length} connections
                  </p>
                  {parsed.issues.length > 0 ? (
                    <p className="mt-1 text-warning">
                      {parsed.issues.length} validation problem(s): it imports as a draft you can
                      fix before publishing.
                    </p>
                  ) : (
                    <p className="mt-1 text-success">Valid definition.</p>
                  )}
                  {parsed.document.requiredCredentials?.length ? (
                    <p className="mt-1 text-muted-foreground">
                      Select credentials again for:{' '}
                      {parsed.document.requiredCredentials.map((c) => c.nodeId).join(', ')}.
                    </p>
                  ) : null}
                </div>
              </div>
              <Field id={nameId} label="Name">
                <Input
                  id={nameId}
                  value={name}
                  maxLength={120}
                  onChange={(e) => setName(e.target.value)}
                />
              </Field>
            </>
          ) : null}
          <FormError message={importMutation.isError ? errorMessage(importMutation.error) : null} />
        </div>
        <DialogFooter>
          <Button onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button
            variant="primary"
            disabled={!parsed?.ok || importMutation.isPending}
            onClick={() => parsed?.ok && importMutation.mutate(parsed.document)}
          >
            Import
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

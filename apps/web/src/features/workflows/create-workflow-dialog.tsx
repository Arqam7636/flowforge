import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useForm } from 'react-hook-form';
import { useNavigate } from 'react-router';
import { z } from '@/lib/zod';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter } from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Input, NativeSelect, Textarea } from '@/components/ui/input';
import { FormError } from '@/features/auth/auth-layout';
import { api, errorMessage, unwrap, type Schemas } from '@/lib/api';
import { qk } from '@/lib/query-keys';

const schema = z.object({
  name: z.string().trim().min(1, 'Enter a name.').max(120),
  description: z.string().max(2000),
  trigger: z.enum(['manual_trigger', 'webhook_trigger', 'schedule_trigger']),
});

function starterDefinition(
  trigger: z.infer<typeof schema>['trigger'],
): Schemas['WorkflowDefinition'] {
  const config =
    trigger === 'schedule_trigger'
      ? { cron: '0 9 * * 1-5', timezone: 'UTC', missedRunPolicy: 'catch_up_one' }
      : {};
  return {
    schemaVersion: 1,
    nodes: [{ id: 'trigger', type: trigger, typeVersion: 1, config }],
    edges: [],
  };
}

export function CreateWorkflowDialog({
  open,
  onOpenChange,
  workspaceId,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  workspaceId: string;
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const form = useForm<z.infer<typeof schema>>({
    resolver: zodResolver(schema),
    defaultValues: { name: '', description: '', trigger: 'manual_trigger' },
  });
  const create = useMutation({
    mutationFn: (v: z.infer<typeof schema>) =>
      unwrap(
        api.POST('/workspaces/{workspaceId}/workflows', {
          params: { path: { workspaceId } },
          body: {
            name: v.name,
            description: v.description,
            definition: starterDefinition(v.trigger),
            presentation: { nodes: { trigger: { x: 0, y: 0 } } },
          },
        }),
      ),
    onSuccess: (wf) => {
      qc.setQueryData(qk.workflow(workspaceId, wf.id), wf);
      void qc.invalidateQueries({ queryKey: [...qk.workflows(workspaceId), 'list'] });
      onOpenChange(false);
      form.reset();
      navigate(`/w/${workspaceId}/workflows/${wf.id}`);
    },
  });
  const e = form.formState.errors;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="Create workflow"
        description="Start from a trigger; add the rest in the editor."
        size="md"
      >
        <form
          noValidate
          onSubmit={form.handleSubmit((v) => create.mutate(v))}
          className="flex flex-col gap-4"
        >
          <FormError message={create.isError ? errorMessage(create.error) : null} />
          <Field id="wf-name" label="Name" error={e.name?.message}>
            <Input id="wf-name" autoFocus {...form.register('name')} />
          </Field>
          <Field id="wf-desc" label="Description" hint="Optional.">
            <Textarea id="wf-desc" rows={2} {...form.register('description')} />
          </Field>
          <Field id="wf-trigger" label="Starts when">
            <NativeSelect id="wf-trigger" {...form.register('trigger')}>
              <option value="manual_trigger">Someone runs it (manual)</option>
              <option value="webhook_trigger">A signed webhook arrives</option>
              <option value="schedule_trigger">A schedule fires</option>
            </NativeSelect>
          </Field>
          <DialogFooter>
            <Button onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={create.isPending}>
              Create and open editor
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

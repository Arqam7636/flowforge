import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useForm } from 'react-hook-form';
import { useNavigate } from 'react-router';
import { toast } from 'sonner';
import { z } from '@/lib/zod';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter } from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { FormError } from '@/features/auth/auth-layout';
import { api, errorMessage, unwrap } from '@/lib/api';
import { qk } from '@/lib/query-keys';

const schema = z.object({ name: z.string().trim().min(1, 'Enter a name.').max(100) });

export function CreateWorkspaceDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const form = useForm<z.infer<typeof schema>>({
    resolver: zodResolver(schema),
    defaultValues: { name: '' },
  });
  const create = useMutation({
    mutationFn: (body: z.infer<typeof schema>) => unwrap(api.POST('/workspaces', { body })),
    onSuccess: async (ws) => {
      await qc.invalidateQueries({ queryKey: qk.me });
      toast.success(`Created ${ws.name}`);
      onOpenChange(false);
      form.reset();
      navigate(`/w/${ws.id}`);
    },
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="Create workspace"
        description="Workspaces isolate workflows, credentials and executions. You will be the owner."
        size="sm"
      >
        <form
          noValidate
          onSubmit={form.handleSubmit((v) => create.mutate(v))}
          className="flex flex-col gap-4"
        >
          <FormError message={create.isError ? errorMessage(create.error) : null} />
          <Field id="ws-name" label="Name" error={form.formState.errors.name?.message}>
            <Input id="ws-name" autoFocus {...form.register('name')} />
          </Field>
          <DialogFooter>
            <Button onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={create.isPending}>
              Create workspace
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { api, unwrap, type Schemas } from '@/lib/api';
import { qk } from '@/lib/query-keys';

export type WorkflowSummary = Schemas['WorkflowSummary'];
export type WorkflowDetail = Schemas['WorkflowDetail'];
export type WorkflowExport = Schemas['WorkflowExport'];

export interface WorkflowFilters {
  search?: string;
  status: 'active' | 'archived';
  sort: 'updated' | 'name' | 'created';
}

export function useWorkflowList(workspaceId: string, filters: WorkflowFilters) {
  return useInfiniteQuery({
    queryKey: qk.workflowList(workspaceId, filters),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      unwrap(
        api.GET('/workspaces/{workspaceId}/workflows', {
          params: {
            path: { workspaceId },
            query: {
              ...filters,
              search: filters.search || undefined,
              cursor: pageParam,
              limit: 25,
            },
          },
          signal,
        }),
      ),
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    placeholderData: keepPreviousData,
  });
}

export function useWorkflow(workspaceId: string, workflowId: string) {
  return useQuery({
    queryKey: qk.workflow(workspaceId, workflowId),
    queryFn: ({ signal }) =>
      unwrap(
        api.GET('/workspaces/{workspaceId}/workflows/{workflowId}', {
          params: { path: { workspaceId, workflowId } },
          signal,
        }),
      ),
    // The editor owns the draft once loaded; background refetches must not clobber local edits.
    refetchOnWindowFocus: false,
    staleTime: Infinity,
  });
}

export function useVersions(workspaceId: string, workflowId: string, enabled = true) {
  return useQuery({
    queryKey: qk.versions(workspaceId, workflowId),
    queryFn: ({ signal }) =>
      unwrap(
        api.GET('/workspaces/{workspaceId}/workflows/{workflowId}/versions', {
          params: { path: { workspaceId, workflowId } },
          signal,
        }),
      ),
    enabled,
  });
}

export function useVersion(workspaceId: string, workflowId: string, version: number | null) {
  return useQuery({
    queryKey: qk.version(workspaceId, workflowId, version ?? 0),
    queryFn: ({ signal }) =>
      unwrap(
        api.GET('/workspaces/{workspaceId}/workflows/{workflowId}/versions/{version}', {
          params: { path: { workspaceId, workflowId, version: version! } },
          signal,
        }),
      ),
    enabled: version !== null,
    staleTime: Infinity, // published versions are immutable
  });
}

export function useWorkflowWebhook(workspaceId: string, workflowId: string, enabled: boolean) {
  return useQuery({
    queryKey: qk.workflowWebhook(workspaceId, workflowId),
    queryFn: ({ signal }) =>
      unwrap(
        api.GET('/workspaces/{workspaceId}/workflows/{workflowId}/webhook', {
          params: { path: { workspaceId, workflowId } },
          signal,
        }),
      ),
    enabled,
    retry: false,
  });
}

export function useCredentials(workspaceId: string, enabled = true) {
  return useQuery({
    queryKey: qk.credentials(workspaceId),
    queryFn: ({ signal }) =>
      unwrap(
        api.GET('/workspaces/{workspaceId}/credentials', {
          params: { path: { workspaceId } },
          signal,
        }),
      ),
    enabled,
  });
}

export function useUpdateWorkflow(workspaceId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      workflowId,
      body,
    }: {
      workflowId: string;
      body: Schemas['UpdateWorkflowRequest'];
    }) =>
      unwrap(
        api.PATCH('/workspaces/{workspaceId}/workflows/{workflowId}', {
          params: { path: { workspaceId, workflowId } },
          body,
        }),
      ),
    onSuccess: (wf) => {
      qc.setQueryData(qk.workflow(workspaceId, wf.id), wf);
      void qc.invalidateQueries({ queryKey: [...qk.workflows(workspaceId), 'list'] });
    },
  });
}

export function useDuplicateWorkflow(workspaceId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (workflowId: string) =>
      unwrap(
        api.POST('/workspaces/{workspaceId}/workflows/{workflowId}/duplicate', {
          params: { path: { workspaceId, workflowId } },
          body: {},
        }),
      ),
    onSuccess: () =>
      void qc.invalidateQueries({ queryKey: [...qk.workflows(workspaceId), 'list'] }),
  });
}

export async function exportWorkflow(workspaceId: string, workflowId: string) {
  return unwrap(
    api.GET('/workspaces/{workspaceId}/workflows/{workflowId}/export', {
      params: { path: { workspaceId, workflowId } },
    }),
  );
}

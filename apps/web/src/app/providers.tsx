import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { type ReactNode } from 'react';
import { Toaster } from 'sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ApiError } from '@/lib/api';
import { qk } from '@/lib/query-keys';
import { useTheme } from '@/lib/theme';

function onAuthError(err: unknown) {
  // An expired or revoked session surfaces as 401 anywhere; re-check the session so the
  // RequireAuth guard redirects to the sign-in page.
  if (err instanceof ApiError && err.status === 401) {
    void queryClient.invalidateQueries({ queryKey: qk.me });
  }
}

export const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: onAuthError }),
  mutationCache: new MutationCache({ onError: onAuthError }),
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      refetchOnWindowFocus: true,
      retry: (count, err) => {
        if (err instanceof ApiError && err.status >= 400 && err.status < 500) return false;
        return count < 2;
      },
    },
  },
});

export function Providers({ children }: { children: ReactNode }) {
  const resolved = useTheme((s) => s.resolved);
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider delayDuration={300}>
        {children}
        <Toaster
          theme={resolved}
          position="bottom-right"
          closeButton
          toastOptions={{ className: 'font-sans text-[13px]' }}
        />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

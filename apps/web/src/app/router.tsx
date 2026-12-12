import { lazy, Suspense, type ComponentType, type ReactNode } from 'react';
import { createBrowserRouter, Outlet } from 'react-router';
import { Spinner } from '@/components/ui/states';
import { RedirectIfAuthenticated, RequireAuth } from '@/features/auth/require-auth';
import { HomeRedirect, WorkspaceLayout } from '@/features/shell/app-shell';
import { NotFoundPage, RouteErrorPage } from './route-error';

function page<T>(loader: () => Promise<T>, name: keyof T) {
  const Component = lazy(async () => ({ default: (await loader())[name] as ComponentType }));
  return (
    <Suspense
      fallback={
        <div className="flex h-full min-h-60 items-center justify-center">
          <Spinner className="size-5" />
          <span className="sr-only">Loading page</span>
        </div>
      }
    >
      <Component />
    </Suspense>
  );
}

const authPages = () => import('@/features/auth/pages');
const guest = (node: ReactNode) => <RedirectIfAuthenticated>{node}</RedirectIfAuthenticated>;

export const router = createBrowserRouter([
  {
    errorElement: <RouteErrorPage />,
    children: [
      { path: '/login', element: guest(page(authPages, 'LoginPage')) },
      { path: '/register', element: guest(page(authPages, 'RegisterPage')) },
      { path: '/forgot-password', element: guest(page(authPages, 'ForgotPasswordPage')) },
      { path: '/reset-password', element: page(authPages, 'ResetPasswordPage') },
      {
        element: (
          <RequireAuth>
            <Outlet />
          </RequireAuth>
        ),
        children: [
          { path: '/', element: <HomeRedirect /> },
          {
            path: '/invitations/accept',
            element: page(
              () => import('@/features/auth/accept-invitation'),
              'AcceptInvitationPage',
            ),
          },
          {
            path: '/account',
            element: page(() => import('@/features/account/account-page'), 'AccountPage'),
          },
          {
            path: '/w/:workspaceId',
            element: <WorkspaceLayout />,
            errorElement: <RouteErrorPage />,
            children: [
              {
                index: true,
                element: page(() => import('@/features/overview/overview-page'), 'OverviewPage'),
              },
              {
                path: 'workflows',
                element: page(() => import('@/features/workflows/workflows-page'), 'WorkflowsPage'),
              },
              {
                path: 'workflows/:workflowId',
                element: page(() => import('@/features/editor/editor-page'), 'EditorPage'),
              },
              {
                path: 'executions',
                element: page(
                  () => import('@/features/executions/executions-page'),
                  'ExecutionsPage',
                ),
              },
              {
                path: 'executions/:executionId',
                element: page(
                  () => import('@/features/executions/execution-detail-page'),
                  'ExecutionDetailPage',
                ),
              },
              {
                path: 'credentials',
                element: page(
                  () => import('@/features/credentials/credentials-page'),
                  'CredentialsPage',
                ),
              },
              {
                path: 'schedules',
                element: page(() => import('@/features/schedules/schedules-page'), 'SchedulesPage'),
              },
              {
                path: 'webhooks',
                element: page(() => import('@/features/webhooks/webhooks-page'), 'WebhooksPage'),
              },
              {
                path: 'settings',
                element: page(() => import('@/features/settings/settings-page'), 'SettingsPage'),
              },
              { path: '*', element: <NotFoundPage /> },
            ],
          },
        ],
      },
      { path: '*', element: <NotFoundPage /> },
    ],
  },
]);

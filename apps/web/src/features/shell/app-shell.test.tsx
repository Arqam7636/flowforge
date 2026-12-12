import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { makeUser, renderWithProviders } from '@/test/render';
import { WorkspaceLayout } from './app-shell';

const routes = [
  {
    path: '/w/:workspaceId',
    element: <WorkspaceLayout />,
    children: [{ index: true, element: <p>content</p> }],
  },
  { path: '/', element: <p>home</p> },
];

describe('workspace navigation (UI hints only; the API enforces access)', () => {
  it('shows credentials, webhooks and settings links to admins', () => {
    renderWithProviders(routes, { path: '/w/ws-1', me: makeUser('admin') });
    const nav = screen.getAllByRole('navigation', { name: 'Workspace' })[0]!;
    for (const name of [
      'Overview',
      'Workflows',
      'Executions',
      'Schedules',
      'Webhooks',
      'Credentials',
      'Settings',
    ]) {
      expect(within(nav).getByRole('link', { name })).toBeInTheDocument();
    }
  });

  it('hides credentials and webhooks from viewers', () => {
    renderWithProviders(routes, { path: '/w/ws-1', me: makeUser('viewer') });
    const nav = screen.getAllByRole('navigation', { name: 'Workspace' })[0]!;
    expect(within(nav).queryByRole('link', { name: 'Credentials' })).toBeNull();
    expect(within(nav).queryByRole('link', { name: 'Webhooks' })).toBeNull();
    expect(within(nav).getByRole('link', { name: 'Executions' })).toBeInTheDocument();
  });

  it('redirects away from a workspace the user is not a member of', async () => {
    renderWithProviders(routes, { path: '/w/other', me: makeUser('owner') });
    expect(await screen.findByText('home')).toBeInTheDocument();
  });
});

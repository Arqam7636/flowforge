import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Activity,
  CalendarClock,
  ChevronsUpDown,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Menu as MenuIcon,
  Monitor,
  Moon,
  Plus,
  Settings,
  Sun,
  User,
  Webhook,
  Workflow,
} from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Link, NavLink, Navigate, Outlet, useMatch, useNavigate, useParams } from 'react-router';
import { Dialog as RadixDialog } from 'radix-ui';
import type { Permission } from '@flowforge/contracts';
import { Logo } from '@/components/brand/logo';
import { Button } from '@/components/ui/button';
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from '@/components/ui/menu';
import { Tooltip } from '@/components/ui/tooltip';
import { useCan, useMembership, useSession } from '@/features/auth/session';
import { api, unwrap } from '@/lib/api';
import { useTheme, type ThemePreference } from '@/lib/theme';
import { cn } from '@/lib/utils';
import { lazy, Suspense } from 'react';

const CreateWorkspaceDialogLazy = lazy(async () => ({
  default: (await import('./create-workspace-dialog')).CreateWorkspaceDialog,
}));

function CreateWorkspaceDialog(props: { open: boolean; onOpenChange: (o: boolean) => void }) {
  return props.open ? (
    <Suspense fallback={null}>
      <CreateWorkspaceDialogLazy {...props} />
    </Suspense>
  ) : null;
}

interface NavEntry {
  to: string;
  label: string;
  icon: typeof Workflow;
  permission?: Permission;
  end?: boolean;
}

const NAV: NavEntry[] = [
  { to: '', label: 'Overview', icon: LayoutDashboard, end: true },
  { to: 'workflows', label: 'Workflows', icon: Workflow },
  { to: 'executions', label: 'Executions', icon: Activity },
  { to: 'schedules', label: 'Schedules', icon: CalendarClock, permission: 'schedules.read' },
  { to: 'webhooks', label: 'Webhooks', icon: Webhook, permission: 'webhooks.read' },
  { to: 'credentials', label: 'Credentials', icon: KeyRound, permission: 'credentials.read' },
  { to: 'settings', label: 'Settings', icon: Settings },
];

function NavItem({
  entry,
  workspaceId,
  collapsed,
  onNavigate,
}: {
  entry: NavEntry;
  workspaceId: string;
  collapsed: boolean;
  onNavigate?: () => void;
}) {
  const allowed = useCan(workspaceId, entry.permission ?? 'workspace.read');
  if (!allowed) return null;
  const Icon = entry.icon;
  const link = (
    <NavLink
      to={`/w/${workspaceId}${entry.to ? `/${entry.to}` : ''}`}
      end={entry.end}
      onClick={onNavigate}
      className={({ isActive }) =>
        cn(
          'flex h-8 items-center gap-2.5 rounded-sm px-2 text-[13px] font-medium text-muted-foreground hover:bg-surface-2 hover:text-foreground',
          isActive && 'bg-accent-soft text-accent hover:bg-accent-soft hover:text-accent',
          collapsed && 'justify-center px-0',
        )
      }
    >
      <Icon className="size-4 shrink-0" aria-hidden />
      {collapsed ? <span className="sr-only">{entry.label}</span> : entry.label}
    </NavLink>
  );
  return collapsed ? (
    <Tooltip content={entry.label} side="right">
      {link}
    </Tooltip>
  ) : (
    link
  );
}

function WorkspaceSwitcher({
  workspaceId,
  collapsed,
}: {
  workspaceId: string;
  collapsed: boolean;
}) {
  const { data: me } = useSession();
  const current = useMembership(workspaceId);
  const navigate = useNavigate();
  const [creating, setCreating] = useState(false);
  return (
    <>
      <Menu>
        <MenuTrigger asChild>
          <button
            className={cn(
              'flex h-9 w-full items-center gap-2 rounded-sm border border-border bg-surface px-2 text-left text-[13px] hover:bg-surface-2',
              collapsed && 'justify-center px-0',
            )}
            aria-label={`Workspace: ${current?.name ?? 'unknown'}. Switch workspace`}
          >
            <span className="flex size-5 shrink-0 items-center justify-center rounded-[3px] bg-surface-2 text-[11px] font-semibold uppercase text-muted-foreground">
              {current?.name.slice(0, 1) ?? '?'}
            </span>
            {collapsed ? null : (
              <>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{current?.name ?? 'Workspace'}</span>
                </span>
                <ChevronsUpDown className="size-3.5 text-muted-foreground" />
              </>
            )}
          </button>
        </MenuTrigger>
        <MenuContent align="start" className="w-64">
          <MenuLabel>Your workspaces</MenuLabel>
          <MenuRadioGroup value={workspaceId} onValueChange={(id) => navigate(`/w/${id}`)}>
            {me?.workspaces.map((w) => (
              <MenuRadioItem key={w.id} value={w.id}>
                <span className="min-w-0 flex-1 truncate">{w.name}</span>
                <span className="text-xs capitalize text-muted-foreground">{w.role}</span>
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
          <MenuSeparator />
          <MenuItem onSelect={() => setCreating(true)}>
            <Plus /> Create workspace
          </MenuItem>
        </MenuContent>
      </Menu>
      <CreateWorkspaceDialog open={creating} onOpenChange={setCreating} />
    </>
  );
}

function UserMenu({ collapsed }: { collapsed: boolean }) {
  const { data: me } = useSession();
  const { preference, setPreference } = useTheme();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const logout = useMutation({
    mutationFn: () => unwrap(api.POST('/auth/logout')),
    onSettled: () => {
      qc.clear();
      navigate('/login', { replace: true });
    },
  });
  if (!me) return null;
  return (
    <Menu>
      <MenuTrigger asChild>
        <button
          className={cn(
            'flex h-10 w-full items-center gap-2 rounded-sm px-2 text-left hover:bg-surface-2',
            collapsed && 'justify-center px-0',
          )}
          aria-label={`Account menu for ${me.user.displayName}`}
        >
          <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-accent-soft text-[11px] font-semibold text-accent">
            {me.user.displayName.slice(0, 1).toUpperCase()}
          </span>
          {collapsed ? null : (
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-medium">{me.user.displayName}</span>
              <span className="block truncate text-xs text-muted-foreground">{me.user.email}</span>
            </span>
          )}
        </button>
      </MenuTrigger>
      <MenuContent align="start" side="top" className="w-56">
        <MenuItem asChild>
          <Link to="/account">
            <User /> Account and sessions
          </Link>
        </MenuItem>
        <MenuSeparator />
        <MenuLabel>Theme</MenuLabel>
        <MenuRadioGroup
          value={preference}
          onValueChange={(v) => setPreference(v as ThemePreference)}
        >
          <MenuRadioItem value="light">
            <Sun className="size-4 text-muted-foreground" /> Light
          </MenuRadioItem>
          <MenuRadioItem value="dark">
            <Moon className="size-4 text-muted-foreground" /> Dark
          </MenuRadioItem>
          <MenuRadioItem value="system">
            <Monitor className="size-4 text-muted-foreground" /> Match system
          </MenuRadioItem>
        </MenuRadioGroup>
        <MenuSeparator />
        <MenuItem onSelect={() => logout.mutate()}>
          <LogOut /> Sign out
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}

function SidebarContents({
  workspaceId,
  collapsed,
  onNavigate,
}: {
  workspaceId: string;
  collapsed: boolean;
  onNavigate?: () => void;
}) {
  return (
    <div className="flex h-full flex-col gap-3 p-2.5">
      <Link
        to={`/w/${workspaceId}`}
        className={cn(
          'flex h-9 items-center rounded-sm px-1.5',
          collapsed && 'justify-center px-0',
        )}
      >
        <Logo withText={!collapsed} />
      </Link>
      <WorkspaceSwitcher workspaceId={workspaceId} collapsed={collapsed} />
      <nav aria-label="Workspace" className="flex flex-col gap-0.5">
        {NAV.map((entry) => (
          <NavItem
            key={entry.to}
            entry={entry}
            workspaceId={workspaceId}
            collapsed={collapsed}
            onNavigate={onNavigate}
          />
        ))}
      </nav>
      <div className="mt-auto border-t border-border pt-2">
        <UserMenu collapsed={collapsed} />
      </div>
    </div>
  );
}

export function WorkspaceLayout() {
  const { workspaceId = '' } = useParams();
  const membership = useMembership(workspaceId);
  const inEditor = useMatch('/w/:workspaceId/workflows/:workflowId');
  const [mobileOpen, setMobileOpen] = useState(false);
  const { data: me } = useSession();
  useEffect(() => {
    if (membership) rememberWorkspace(membership.id);
  }, [membership]);

  if (me && !membership) {
    // Unknown or inaccessible workspace id: do not reveal whether it exists.
    return <Navigate to="/" replace />;
  }
  const collapsed = !!inEditor;

  return (
    <div className="flex h-dvh overflow-hidden bg-background">
      <a
        href="#main"
        className="sr-only z-50 rounded-sm bg-surface px-3 py-2 focus:not-sr-only focus:absolute focus:left-2 focus:top-2"
      >
        Skip to content
      </a>
      <aside
        className={cn(
          'hidden shrink-0 border-r border-border bg-surface md:block',
          collapsed ? 'w-14' : 'w-56',
        )}
        aria-label="Sidebar"
      >
        <SidebarContents workspaceId={workspaceId} collapsed={collapsed} />
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-12 items-center gap-2 border-b border-border bg-surface px-3 md:hidden">
          <RadixDialog.Root open={mobileOpen} onOpenChange={setMobileOpen}>
            <RadixDialog.Trigger asChild>
              <Button variant="ghost" size="icon" aria-label="Open navigation">
                <MenuIcon />
              </Button>
            </RadixDialog.Trigger>
            <RadixDialog.Portal>
              <RadixDialog.Overlay className="fixed inset-0 z-50 bg-black/40" />
              <RadixDialog.Content
                className="fixed inset-y-0 left-0 z-50 w-64 border-r border-border bg-surface"
                aria-describedby={undefined}
              >
                <RadixDialog.Title className="sr-only">Navigation</RadixDialog.Title>
                <SidebarContents
                  workspaceId={workspaceId}
                  collapsed={false}
                  onNavigate={() => setMobileOpen(false)}
                />
              </RadixDialog.Content>
            </RadixDialog.Portal>
          </RadixDialog.Root>
          <Logo />
        </div>
        <main id="main" className="min-h-0 flex-1 overflow-y-auto">
          <Outlet />
        </main>
      </div>
    </div>
  );
}

export function NoWorkspace({ children }: { children?: ReactNode }) {
  const [creating, setCreating] = useState(false);
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center gap-3 px-6 text-center">
      <Logo />
      <h1 className="mt-4 text-lg font-semibold">You are not in a workspace yet</h1>
      <p className="max-w-sm text-[13px] text-muted-foreground">
        Create one to start building workflows, or open an invitation link from a teammate.
      </p>
      {children}
      <Button variant="primary" onClick={() => setCreating(true)}>
        <Plus /> Create workspace
      </Button>
      <CreateWorkspaceDialog open={creating} onOpenChange={setCreating} />
    </div>
  );
}

const LAST_WORKSPACE_KEY = 'flowforge.lastWorkspace';

export function rememberWorkspace(id: string): void {
  try {
    localStorage.setItem(LAST_WORKSPACE_KEY, id);
  } catch {
    /* non-essential */
  }
}

export function HomeRedirect() {
  const { data: me } = useSession();
  if (!me) return null;
  if (me.workspaces.length === 0) return <NoWorkspace />;
  let last: string | null = null;
  try {
    last = localStorage.getItem(LAST_WORKSPACE_KEY);
  } catch {
    last = null;
  }
  const target = me.workspaces.find((w) => w.id === last) ?? me.workspaces[0]!;
  return <Navigate to={`/w/${target.id}`} replace />;
}

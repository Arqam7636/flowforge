import { AlertTriangle } from 'lucide-react';
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { isRouteErrorResponse, Link, useRouteError } from 'react-router';
import { Button } from '@/components/ui/button';

export function RouteErrorPage() {
  const error = useRouteError();
  const notFound = isRouteErrorResponse(error) && error.status === 404;
  if (notFound) return <NotFoundPage />;
  return (
    <div
      role="alert"
      className="flex min-h-[60vh] flex-col items-center justify-center gap-3 px-6 text-center"
    >
      <AlertTriangle className="size-6 text-danger" />
      <h1 className="text-lg font-semibold">This page hit an unexpected error</h1>
      <p className="max-w-md text-[13px] text-muted-foreground">
        {error instanceof Error
          ? error.message
          : 'Reload the page to try again. If it keeps happening, check the browser console for details.'}
      </p>
      <div className="flex gap-2">
        <Button onClick={() => window.location.reload()}>Reload</Button>
        <Button asChild variant="primary">
          <Link to="/">Go home</Link>
        </Button>
      </div>
    </div>
  );
}

export function NotFoundPage() {
  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center gap-3 px-6 text-center">
      <p className="font-mono text-sm text-muted-foreground">404</p>
      <h1 className="text-lg font-semibold">Nothing lives at this address</h1>
      <p className="max-w-md text-[13px] text-muted-foreground">
        The link may be outdated, or the resource belongs to a workspace you are not a member of.
      </p>
      <Button asChild variant="primary">
        <Link to="/">Go to your workspace</Link>
      </Button>
    </div>
  );
}

/** Contains rendering errors inside a panel (e.g. the canvas) so the rest of the page keeps working. */
export class ErrorBoundary extends Component<
  { children: ReactNode; fallback?: (error: Error, reset: () => void) => ReactNode },
  { error: Error | null }
> {
  override state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('UI error boundary caught', error, info.componentStack);
  }

  reset = () => this.setState({ error: null });

  override render() {
    if (this.state.error) {
      return this.props.fallback ? (
        this.props.fallback(this.state.error, this.reset)
      ) : (
        <div role="alert" className="flex flex-col items-center gap-2 p-8 text-center">
          <AlertTriangle className="size-5 text-danger" />
          <p className="font-medium">This panel failed to render</p>
          <p className="text-[13px] text-muted-foreground">{this.state.error.message}</p>
          <Button size="sm" onClick={this.reset}>
            Try again
          </Button>
        </div>
      );
    }
    return this.props.children;
  }
}

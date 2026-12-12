import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';
import {
  EXECUTION_STATUS_META,
  NODE_STATE_META,
  type ExecutionStatus,
  type NodeState,
  type StatusMeta,
} from './status-meta';

function MetaBadge({
  meta,
  className,
  compact,
}: {
  meta: StatusMeta;
  className?: string;
  compact?: boolean;
}) {
  const Icon = meta.icon;
  return (
    <Badge tone={meta.tone} className={className} title={compact ? meta.label : undefined}>
      <Icon aria-hidden className={cn(meta.live && 'animate-spin [animation-duration:1.6s]')} />
      {compact ? <span className="sr-only">{meta.label}</span> : meta.label}
    </Badge>
  );
}

export function ExecutionStatusBadge({
  status,
  className,
  compact,
}: {
  status: ExecutionStatus;
  className?: string;
  compact?: boolean;
}) {
  return <MetaBadge meta={EXECUTION_STATUS_META[status]} className={className} compact={compact} />;
}

export function NodeStateBadge({
  state,
  className,
  compact,
}: {
  state: NodeState;
  className?: string;
  compact?: boolean;
}) {
  return <MetaBadge meta={NODE_STATE_META[state]} className={className} compact={compact} />;
}

import {
  Ban,
  CheckCircle2,
  CircleDashed,
  CircleDot,
  CircleHelp,
  Clock,
  Hourglass,
  Loader2,
  type LucideIcon,
  RotateCw,
  SkipForward,
  TimerOff,
  XCircle,
} from 'lucide-react';
import type { Schemas } from '@/lib/api';
import type { BadgeTone } from '@/components/ui/badge';

export type ExecutionStatus = Schemas['ExecutionStatus'];
export type NodeState = Schemas['NodeState'];

export interface StatusMeta {
  label: string;
  tone: BadgeTone;
  icon: LucideIcon;
  /** Spin the icon (work in progress). */
  live?: boolean;
  description: string;
}

export const EXECUTION_STATUS_META: Record<ExecutionStatus, StatusMeta> = {
  QUEUED: {
    label: 'Queued',
    tone: 'neutral',
    icon: Clock,
    description: 'Waiting for the orchestrator to start it.',
  },
  RUNNING: {
    label: 'Running',
    tone: 'accent',
    icon: Loader2,
    live: true,
    description: 'Nodes are being scheduled and executed.',
  },
  CANCELLING: {
    label: 'Cancelling',
    tone: 'warning',
    icon: Loader2,
    live: true,
    description: 'Cancellation accepted; waiting for running nodes to stop.',
  },
  SUCCEEDED: {
    label: 'Succeeded',
    tone: 'success',
    icon: CheckCircle2,
    description: 'Every node finished and none failed.',
  },
  FAILED: {
    label: 'Failed',
    tone: 'danger',
    icon: XCircle,
    description: 'A node failed, so the workflow stopped.',
  },
  CANCELLED: { label: 'Cancelled', tone: 'neutral', icon: Ban, description: 'Stopped by a user.' },
  TIMED_OUT: {
    label: 'Timed out',
    tone: 'danger',
    icon: TimerOff,
    description: 'The workflow deadline passed.',
  },
};

export const NODE_STATE_META: Record<NodeState, StatusMeta> = {
  PENDING: {
    label: 'Pending',
    tone: 'neutral',
    icon: CircleDashed,
    description: 'Waiting for upstream nodes.',
  },
  READY: {
    label: 'Ready',
    tone: 'neutral',
    icon: CircleDot,
    description: 'Dependencies are met; waiting for a worker.',
  },
  RUNNING: {
    label: 'Running',
    tone: 'accent',
    icon: Loader2,
    live: true,
    description: 'A worker is executing this node.',
  },
  RETRY_WAIT: {
    label: 'Retry scheduled',
    tone: 'warning',
    icon: RotateCw,
    description: 'The last attempt failed with a retryable error; another attempt is scheduled.',
  },
  WAITING: {
    label: 'Waiting',
    tone: 'waiting',
    icon: Hourglass,
    description: 'Durable delay in progress.',
  },
  SUCCEEDED: {
    label: 'Succeeded',
    tone: 'success',
    icon: CheckCircle2,
    description: 'Finished with an output.',
  },
  FAILED: {
    label: 'Failed',
    tone: 'danger',
    icon: XCircle,
    description: 'Failed permanently or ran out of attempts.',
  },
  SKIPPED: {
    label: 'Skipped',
    tone: 'neutral',
    icon: SkipForward,
    description: 'Not on the branch that was taken.',
  },
  CANCELLED: {
    label: 'Cancelled',
    tone: 'neutral',
    icon: Ban,
    description: 'Resolved because the execution stopped.',
  },
  TIMED_OUT: {
    label: 'Timed out',
    tone: 'danger',
    icon: TimerOff,
    description: 'Exceeded its timeout on the final attempt.',
  },
  OUTCOME_UNKNOWN: {
    label: 'Outcome unknown',
    tone: 'unknown',
    icon: CircleHelp,
    description:
      'The side effect may or may not have happened (for example the connection dropped after the request was sent). FlowForge does not retry these automatically; check the target system before re-running.',
  },
};

export const TERMINAL_EXECUTION: ReadonlySet<ExecutionStatus> = new Set([
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
  'TIMED_OUT',
]);
export const TERMINAL_NODE: ReadonlySet<NodeState> = new Set([
  'SUCCEEDED',
  'FAILED',
  'SKIPPED',
  'CANCELLED',
  'TIMED_OUT',
  'OUTCOME_UNKNOWN',
]);

export function isExecutionActive(status: ExecutionStatus): boolean {
  return !TERMINAL_EXECUTION.has(status);
}

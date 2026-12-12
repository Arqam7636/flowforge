import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { ExecutionStatusBadge, NodeStateBadge } from './status-badge';
import { EXECUTION_STATUS_META, NODE_STATE_META, isExecutionActive } from './status-meta';

describe('status presentation', () => {
  it('has a label, tone and icon for every execution status and node state', () => {
    for (const meta of [
      ...Object.values(EXECUTION_STATUS_META),
      ...Object.values(NODE_STATE_META),
    ]) {
      expect(meta.label.length).toBeGreaterThan(0);
      expect(meta.tone).toBeTruthy();
      expect(meta.icon).toBeTruthy();
    }
  });

  it('renders text, not colour alone, for each status', () => {
    render(<ExecutionStatusBadge status="FAILED" />);
    expect(screen.getByText('Failed')).toBeInTheDocument();
  });

  it('keeps an accessible label when compact', () => {
    render(<NodeStateBadge state="OUTCOME_UNKNOWN" compact />);
    expect(screen.getByText('Outcome unknown')).toHaveClass('sr-only');
  });

  it('treats only terminal statuses as inactive', () => {
    expect(isExecutionActive('CANCELLING')).toBe(true);
    expect(isExecutionActive('QUEUED')).toBe(true);
    expect(isExecutionActive('TIMED_OUT')).toBe(false);
  });
});

import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { qk } from '@/lib/query-keys';
import { makeUser } from '@/test/render';
import { operandToText, textToOperand } from './condition-builder';
import { HttpRequestForm, ScheduleTriggerForm } from './node-forms';

function renderForm(ui: React.ReactNode, role: 'admin' | 'viewer' = 'admin') {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  qc.setQueryData(qk.me, makeUser(role));
  qc.setQueryData(qk.credentials('ws-1'), {
    items: [
      {
        id: 'c-key',
        name: 'Partner key',
        type: 'api_key',
        version: 1,
        createdBy: null,
        createdAt: '',
        updatedAt: '',
        lastUsedAt: null,
        revokedAt: null,
        usage: { workflowCount: 0 },
      },
      {
        id: 'c-smtp',
        name: 'Mail',
        type: 'smtp',
        version: 1,
        createdBy: null,
        createdAt: '',
        updatedAt: '',
        lastUsedAt: null,
        revokedAt: null,
        usage: { workflowCount: 0 },
      },
    ],
  });
  return render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>{ui}</TooltipProvider>
    </QueryClientProvider>,
  );
}

const base = { readOnly: false, workspaceId: 'ws-1', workflowId: 'wf-1', isPublished: false };

describe('HttpRequestForm', () => {
  it('hides the body for GET and offers only HTTP credential types', () => {
    renderForm(
      <HttpRequestForm {...base} config={{ method: 'GET', url: 'https://x' }} set={vi.fn()} />,
    );
    expect(screen.queryByLabelText('JSON body')).toBeNull();
    const select = screen.getByLabelText('Credential');
    expect(select).toHaveTextContent('Partner key');
    expect(select).not.toHaveTextContent('Mail');
  });

  it('asks where to place an api_key credential and drops the body when switching to GET', () => {
    const set = vi.fn();
    renderForm(
      <HttpRequestForm
        {...base}
        config={{ method: 'POST', url: 'https://x', body: { a: 1 }, credentialId: 'c-key' }}
        set={set}
      />,
    );
    expect(screen.getByLabelText('Send key in')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Method'), { target: { value: 'GET' } });
    expect(set).toHaveBeenCalledWith({ method: 'GET', body: undefined }, 'method');
  });

  it('flags invalid templates in the URL', () => {
    renderForm(
      <HttpRequestForm
        {...base}
        config={{ method: 'GET', url: 'https://x/{{ $env.SECRET }}' }}
        set={vi.fn()}
      />,
    );
    expect(screen.getByLabelText('URL')).toHaveAttribute('aria-invalid', 'true');
  });
});

describe('ScheduleTriggerForm', () => {
  it('reports cron and timezone problems with the shared validator', () => {
    renderForm(
      <ScheduleTriggerForm
        {...base}
        config={{ cron: '61 * * * *', timezone: 'Mars/Base' }}
        set={vi.fn()}
      />,
    );
    expect(screen.getByText(/minute: value 61/)).toBeInTheDocument();
    expect(screen.getByText('Choose an IANA timezone from the list.')).toBeInTheDocument();
  });
});

describe('condition operands', () => {
  it.each([
    [5, '5'],
    [true, 'true'],
    ['{{ $trigger.body.x }}', '{{ $trigger.body.x }}'],
    ['5', '"5"'],
    [null, 'null'],
  ])('round-trips %o', (value, text) => {
    expect(operandToText(value)).toBe(text);
    expect(textToOperand(text)).toEqual(value);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@/lib/api';
import { DraftSaver, type DraftPayload, type SaveStatus } from './draft-saver';

const def = { schemaVersion: 1 as const, nodes: [], edges: [] };

function harness(saveImpl?: (p: DraftPayload) => Promise<{ revision: number; updatedAt: string }>) {
  const local = { version: 0, savedVersion: 0, revision: 1 };
  const statuses: SaveStatus[] = [];
  const save = vi.fn(
    saveImpl ?? (async (p: DraftPayload) => ({ revision: p.revision + 1, updatedAt: 'now' })),
  );
  const saver = new DraftSaver({
    read: () => ({ definition: def, presentation: {}, ...local }),
    save,
    onSaved: (version, r) => {
      local.savedVersion = version;
      local.revision = r.revision;
    },
    onStatus: (s) => statuses.push(s),
    delayMs: 2000,
  });
  const edit = () => {
    local.version += 1;
    saver.schedule();
  };
  return { local, statuses, save, saver, edit };
}

describe('DraftSaver', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('debounces bursts of edits into one save with the base revision', async () => {
    const h = harness();
    h.edit();
    h.edit();
    h.edit();
    await vi.advanceTimersByTimeAsync(1999);
    expect(h.save).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.save).toHaveBeenCalledTimes(1);
    expect(h.save.mock.calls[0]![0]).toMatchObject({ revision: 1, version: 3 });
    expect(h.local).toEqual({ version: 3, savedVersion: 3, revision: 2 });
    expect(h.statuses.at(-1)).toBe('saved');
  });

  it('saves again after edits made during an in-flight save, using the new revision', async () => {
    let release!: () => void;
    const h = harness(
      (p) =>
        new Promise((resolve) => {
          release = () => resolve({ revision: p.revision + 1, updatedAt: 'x' });
        }),
    );
    h.edit();
    const first = h.saver.flush();
    h.edit(); // edited while saving
    release();
    await first;
    expect(h.local.savedVersion).toBe(1);
    await vi.advanceTimersByTimeAsync(2000);
    release();
    await vi.runAllTimersAsync();
    expect(h.save).toHaveBeenCalledTimes(2);
    expect(h.save.mock.calls[1]![0]).toMatchObject({ revision: 2, version: 2 });
    expect(h.local.savedVersion).toBe(2);
  });

  it('stops autosaving on a revision conflict until resolved, keeping local changes', async () => {
    const h = harness(async () => {
      throw new ApiError(
        409,
        { type: 'about:blank', title: 'Conflict', status: 409, code: 'draft-revision-conflict' },
        'conflict',
      );
    });
    h.edit();
    expect(await h.saver.flush()).toBe(false);
    expect(h.saver.current).toBe('conflict');
    expect(h.local.savedVersion).toBe(0); // unsaved edits remain dirty
    h.edit();
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.save).toHaveBeenCalledTimes(1);
    h.saver.resolveConflict();
    expect(h.saver.current).toBe('idle');
  });

  it('reports non-conflict failures as errors and retries on the next edit', async () => {
    let fail = true;
    const h = harness(async (p) => {
      if (fail) throw new ApiError(0, null, 'offline');
      return { revision: p.revision + 1, updatedAt: 'x' };
    });
    h.edit();
    await h.saver.flush();
    expect(h.saver.current).toBe('error');
    fail = false;
    h.edit();
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.saver.current).toBe('saved');
    expect(h.local.savedVersion).toBe(2);
  });

  it('flush is a no-op when nothing changed', async () => {
    const h = harness();
    expect(await h.saver.flush()).toBe(true);
    expect(h.save).not.toHaveBeenCalled();
  });
});

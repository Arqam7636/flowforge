import type { WorkflowDefinition, WorkflowPresentation } from '@flowforge/workflow-schema';
import { ApiError } from '@/lib/api';

export type SaveStatus = 'idle' | 'pending' | 'saving' | 'saved' | 'error' | 'conflict';

export interface DraftPayload {
  definition: WorkflowDefinition;
  presentation: WorkflowPresentation;
  revision: number;
  version: number;
}

export interface SaveResult {
  revision: number;
  updatedAt: string;
}

export interface DraftSaverOptions<R extends SaveResult> {
  /** Reads the current local state (called when a save starts). */
  read: () => DraftPayload & { savedVersion: number };
  save: (payload: DraftPayload) => Promise<R>;
  onSaved: (version: number, result: R) => void;
  onStatus: (status: SaveStatus, error?: unknown) => void;
  delayMs?: number;
}

/**
 * Debounced, single-flight draft saving with optimistic concurrency.
 *
 * - At most one save is in flight; changes made during a save trigger another save afterwards.
 * - Each save sends the revision the local state is based on. A 409 puts the saver into
 *   `conflict` and stops autosave until `resolveConflict` is called: local edits are never
 *   overwritten or dropped silently.
 * - `version` (local change counter) lets `onSaved` tell whether edits happened mid-save.
 */
export class DraftSaver<R extends SaveResult> {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<void> | null = null;
  private again = false;
  private status: SaveStatus = 'idle';

  constructor(private readonly opts: DraftSaverOptions<R>) {}

  get current(): SaveStatus {
    return this.status;
  }

  private setStatus(status: SaveStatus, error?: unknown) {
    this.status = status;
    this.opts.onStatus(status, error);
  }

  /** Call after every local change. */
  schedule(): void {
    if (this.status === 'conflict') return;
    if (this.timer) clearTimeout(this.timer);
    this.setStatus(this.inFlight ? 'saving' : 'pending');
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, this.opts.delayMs ?? 2000);
  }

  /** Saves immediately (Cmd/Ctrl+S, before publish/run). Resolves when local state is persisted or a save fails. */
  async flush(): Promise<boolean> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.status === 'conflict') return false;
    if (this.inFlight) {
      this.again = true;
      await this.inFlight;
      return this.status === 'saved' || this.status === 'idle';
    }
    const state = this.opts.read();
    if (state.version === state.savedVersion) {
      if (this.status === 'pending') this.setStatus('saved');
      return this.status !== 'error';
    }
    this.setStatus('saving');
    const { savedVersion: _ignored, ...payload } = state;
    this.inFlight = (async () => {
      try {
        const result = await this.opts.save(payload);
        this.opts.onSaved(payload.version, result);
        this.setStatus('saved');
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          this.again = false;
          this.setStatus('conflict', err);
        } else {
          this.setStatus('error', err);
        }
      } finally {
        this.inFlight = null;
      }
    })();
    await this.inFlight;
    if (this.again && this.status === 'saved') {
      this.again = false;
      return this.flush();
    }
    const after = this.opts.read();
    if (this.status === 'saved' && after.version !== after.savedVersion) this.schedule();
    return this.status === 'saved';
  }

  /** Leave the conflict state after the caller reloaded or re-based the draft. */
  resolveConflict(): void {
    if (this.status === 'conflict') this.setStatus('idle');
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

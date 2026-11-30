import { captureStateSchema, type CaptureState, type SavedItem } from '@magpie/shared';

import type {
  CaptureCheckpoint,
  CaptureScanRow,
  CaptureStore,
  CaptureTarget,
  ClaimResult,
  TerminalWrite,
} from '../capture/worker.js';
import { checkpointCaptureOcr, checkpointCaptureTranscript } from './capture-media.js';
import { createServiceClient } from './client.js';
import { ITEM_COLUMNS, throwQueryError, toSavedItem, type SavedItemRow } from './items.js';

interface ScanRow {
  id: string;
  user_id: string;
  status: 'queued' | 'processing';
  updated_at: string;
}

type ServiceClient = ReturnType<typeof createServiceClient>;

function initialCaptureState() {
  return { completedSteps: [], failureReason: null };
}

class SupabaseCaptureStore implements CaptureStore {
  constructor(private readonly client: ServiceClient) {}

  async scanBatch(afterId: string | null, limit: number): Promise<CaptureScanRow[]> {
    let query = this.client
      .from('saved_items')
      .select('id,user_id,status,updated_at')
      .in('status', ['queued', 'processing']);

    if (afterId !== null) query = query.gt('id', afterId);

    const { data, error } = await query
      .order('id', { ascending: true })
      .limit(limit)
      .returns<ScanRow[]>();

    if (error) throwQueryError(error);

    return (data ?? []).map((row) => ({
      id: row.id,
      userId: row.user_id,
      status: row.status,
      updatedAt: row.updated_at,
    }));
  }

  async claimQueued(row: CaptureScanRow): Promise<ClaimResult> {
    const { data, error } = await this.client
      .from('saved_items')
      .update({
        status: 'processing',
        status_reason: null,
        capture_state: initialCaptureState(),
      })
      .eq('id', row.id)
      .eq('user_id', row.userId)
      .eq('status', 'queued')
      .eq('updated_at', row.updatedAt)
      .select(ITEM_COLUMNS)
      .maybeSingle<SavedItemRow>();

    if (error) throwQueryError(error);

    return data ? { kind: 'claimed', item: toSavedItem(data) } : { kind: 'lost' };
  }

  /**
   * Single-instance deployment only: the backend must run as exactly one
   * instance. The capture queue is in-process; this reclaims any processing row
   * and bumps `updated_at`, so a second replica would steal live claims,
   * duplicate provider work, and share `os.tmpdir()/magpie/{itemId}`. Do not
   * scale horizontally until a DB lease/claim token ships.
   */
  async refreshProcessing(row: CaptureScanRow): Promise<ClaimResult> {
    const { data: current, error } = await this.client
      .from('saved_items')
      .select(ITEM_COLUMNS)
      .eq('id', row.id)
      .eq('user_id', row.userId)
      .eq('status', 'processing')
      .maybeSingle<SavedItemRow>();

    if (error) throwQueryError(error);
    if (!current) return { kind: 'lost' };

    let captureState: { completedSteps: string[]; failureReason: string | null };
    if (current.capture_state === null) {
      captureState = initialCaptureState();
    } else {
      const parsed = captureStateSchema.safeParse(current.capture_state);
      if (!parsed.success) {
        return {
          kind: 'invalid_state',
          target: {
            id: current.id,
            userId: current.user_id,
            updatedAt: current.updated_at,
          },
        };
      }
      captureState = parsed.data;
    }

    const { data, error: writeError } = await this.client
      .from('saved_items')
      .update({ capture_state: captureState })
      .eq('id', current.id)
      .eq('user_id', current.user_id)
      .eq('status', 'processing')
      .eq('updated_at', current.updated_at)
      .select(ITEM_COLUMNS)
      .maybeSingle<SavedItemRow>();

    if (writeError) throwQueryError(writeError);

    return data ? { kind: 'claimed', item: toSavedItem(data) } : { kind: 'lost' };
  }

  async checkpoint(item: SavedItem, progress: CaptureCheckpoint): Promise<SavedItem | null> {
    const captureState: CaptureState = {
      completedSteps: progress.completedSteps,
      failureReason: null,
    };
    const used = progress.embedRequestsUsed ?? item.captureState?.embedRequestsUsed;
    if (used !== undefined) captureState.embedRequestsUsed = used;
    const unresolved = progress.embedAttemptUnresolved ?? item.captureState?.embedAttemptUnresolved;
    if (unresolved !== undefined) captureState.embedAttemptUnresolved = unresolved;
    const postPending = progress.embedPostPagePending ?? item.captureState?.embedPostPagePending;
    if (postPending !== undefined) captureState.embedPostPagePending = postPending;
    const transientVideo = progress.igTransientVideo ?? item.captureState?.igTransientVideo;
    if (transientVideo !== undefined) captureState.igTransientVideo = transientVideo;

    if (progress.stage !== undefined) {
      const claim = { id: item.id, userId: item.userId, updatedAt: item.updatedAt };
      const checkpointed =
        progress.stage.stage === 'transcript'
          ? await checkpointCaptureTranscript(
              claim,
              progress.stage.rows,
              captureState,
              progress.transcriptStatus,
            )
          : await checkpointCaptureOcr(
              claim,
              progress.stage.rows,
              captureState,
              progress.transcriptStatus,
            );

      if (checkpointed.kind === 'lost') return null;
      if (checkpointed.kind === 'failed') throw checkpointed.error;
      return checkpointed.item;
    }

    const update: Record<string, unknown> = {
      capture_state: captureState,
      transcript_status: progress.transcriptStatus,
    };
    if (progress.title !== undefined) update.title = progress.title;
    if (progress.caption !== undefined) update.caption = progress.caption;

    const { data, error } = await this.client
      .from('saved_items')
      .update(update)
      .eq('id', item.id)
      .eq('user_id', item.userId)
      .eq('status', 'processing')
      .eq('updated_at', item.updatedAt)
      .select(ITEM_COLUMNS)
      .maybeSingle<SavedItemRow>();

    if (error) throwQueryError(error);

    return data ? toSavedItem(data) : null;
  }

  async finish(target: CaptureTarget, terminal: TerminalWrite): Promise<boolean> {
    return this.applyTerminal(target, terminal);
  }

  async finishInvalid(target: CaptureTarget, terminal: TerminalWrite): Promise<boolean> {
    return this.applyTerminal(target, terminal);
  }

  private async applyTerminal(target: CaptureTarget, terminal: TerminalWrite): Promise<boolean> {
    const { data, error } = await this.client
      .from('saved_items')
      .update({
        status: terminal.status,
        status_reason: terminal.statusReason,
        transcript_status: terminal.transcriptStatus,
        capture_state: terminal.captureState,
      })
      .eq('id', target.id)
      .eq('user_id', target.userId)
      .eq('status', 'processing')
      .eq('updated_at', target.updatedAt)
      .select('id')
      .maybeSingle<{ id: string }>();

    if (error) throwQueryError(error);

    return data !== null;
  }
}

export function createSupabaseCaptureStore(
  client: ServiceClient = createServiceClient(),
): CaptureStore {
  return new SupabaseCaptureStore(client);
}

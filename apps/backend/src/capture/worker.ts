import {
  CAPTURE_STEPS,
  transcriptStatusSchema,
  type CaptureState,
  type CaptureStep,
  type SavedItem,
  type TranscriptStatus,
} from '@magpie/shared';

import type { CaptureOcrRow, CaptureTranscriptRow } from '../db/capture-media.js';
import { narrowDataApiError } from '../errors.js';
import { cleanupInstagramAttempt } from './instagram-download.js';
import { hasSupportedInstagramPath } from './source.js';

export interface CaptureScanRow {
  id: string;
  userId: string;
  status: 'queued' | 'processing';
  updatedAt: string;
}

export interface CaptureTarget {
  id: string;
  userId: string;
  updatedAt: string;
}

export type ClaimResult =
  | { kind: 'claimed'; item: SavedItem }
  | { kind: 'lost' }
  | { kind: 'invalid_state'; target: CaptureTarget };

export type CaptureStagePayload =
  { stage: 'transcript'; rows: CaptureTranscriptRow[] } | { stage: 'ocr'; rows: CaptureOcrRow[] };

export interface CaptureCheckpoint {
  completedSteps: CaptureStep[];
  transcriptStatus: TranscriptStatus;
  title?: string | null;
  caption?: string | null;
  embedRequestsUsed?: number;
  embedAttemptUnresolved?: boolean;
  embedPostPagePending?: boolean;
  igTransientVideo?: boolean;
  stage?: CaptureStagePayload;
}

export type CaptureCompletionMode =
  'caption_only_video' | 'caption_only_image' | 'media_with_audio' | 'media_without_audio';

export type CaptureOutcome =
  | { kind: 'done'; mode: CaptureCompletionMode }
  | { kind: 'needs_media'; failureReason: string; statusReason: string }
  | { kind: 'failed'; failureReason: string; statusReason: string };

export type RunCapture = (
  item: SavedItem,
  checkpoint: (progress: CaptureCheckpoint) => Promise<SavedItem>,
) => Promise<CaptureOutcome>;

export interface TerminalWrite {
  status: 'done' | 'needs_media' | 'failed';
  statusReason: string | null;
  transcriptStatus: TranscriptStatus;
  captureState: CaptureState;
}

export interface CaptureStore {
  scanBatch(afterId: string | null, limit: number): Promise<CaptureScanRow[]>;
  claimQueued(row: CaptureScanRow): Promise<ClaimResult>;
  refreshProcessing(row: CaptureScanRow): Promise<ClaimResult>;
  checkpoint(item: SavedItem, progress: CaptureCheckpoint): Promise<SavedItem | null>;
  finish(target: CaptureTarget, terminal: TerminalWrite): Promise<boolean>;
  finishInvalid(target: CaptureTarget, terminal: TerminalWrite): Promise<boolean>;
}

export interface CaptureWorker {
  reserve(itemId: string): void;
  release(itemId: string): void;
  wake(): void;
  start(): void;
  stop(): void;
  drain(): Promise<void>;
}

/** The row disappeared or the guarded write lost its expected `updated_at`. */
export class ClaimLostError extends Error {
  constructor(message = 'Capture claim lost') {
    super(message);
    this.name = 'ClaimLostError';
  }
}

/** A transport/storage failure while persisting progress; never terminalizable. */
export class CaptureStorageError extends Error {
  constructor(message = 'Capture storage failure', options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'CaptureStorageError';
  }
}

/** A runner supplied progress that broke the ordering or monotonicity contract. */
export class CheckpointValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CheckpointValidationError';
  }
}

/**
 * The attempt directory is still present. The worker keeps the obligation,
 * skips the row until removal succeeds, and never writes a `done` terminal
 * while it is unresolved. A non-done outcome is written immediately and the
 * cleanup obligation is retried independently.
 */
export class CaptureCleanupPending extends Error {
  constructor(
    readonly directory: string,
    readonly outcome: CaptureOutcome | null = null,
    options?: { cause?: unknown },
  ) {
    super('Capture temp cleanup is pending', options);
    this.name = 'CaptureCleanupPending';
  }
}

const SCAN_BATCH_SIZE = 25;
const DEFAULT_INTERVAL_MS = 30_000;
const CAPTURE_FAILED = 'capture_failed';
const SAFE_FAILED_REASON = 'Capture failed. Try sharing the link again.';

/** Log only a provider/PostgREST code and message; never payloads or credentials. */
function logSwallowedError(scope: string, error: unknown): void {
  const { code, message } = narrowDataApiError(error);
  console.error(`[capture-worker] ${scope} failed:`, code, message);
}

const DONE_REQUIREMENTS: Record<
  CaptureCompletionMode,
  { steps: readonly CaptureStep[]; transcriptStatus: TranscriptStatus }
> = {
  caption_only_video: { steps: ['caption'], transcriptStatus: 'skipped' },
  caption_only_image: { steps: ['caption'], transcriptStatus: 'not_applicable' },
  media_with_audio: { steps: ['caption', 'transcript', 'ocr'], transcriptStatus: 'processed' },
  media_without_audio: { steps: ['caption', 'ocr'], transcriptStatus: 'not_applicable' },
};

function validateCheckpoint(
  progress: CaptureCheckpoint,
  existing: CaptureState | null,
): CaptureCheckpoint {
  if (!Array.isArray(progress.completedSteps)) {
    throw new CheckpointValidationError('completedSteps must be an array');
  }

  const transcript = transcriptStatusSchema.safeParse(progress.transcriptStatus);
  if (!transcript.success) {
    throw new CheckpointValidationError('invalid transcript status');
  }

  let previousIndex = -1;
  const steps = progress.completedSteps;
  for (const step of steps) {
    const index = CAPTURE_STEPS.indexOf(step);
    if (index === -1) {
      throw new CheckpointValidationError(`unknown capture step: ${String(step)}`);
    }
    if (index <= previousIndex) {
      throw new CheckpointValidationError('completed steps must be unique and ordered');
    }
    previousIndex = index;
  }

  for (const step of existing?.completedSteps ?? []) {
    if (!steps.includes(step)) {
      throw new CheckpointValidationError('completed steps must be monotonic');
    }
  }

  const previousUsed = existing?.embedRequestsUsed ?? 0;
  const previousUnresolved = existing?.embedAttemptUnresolved === true;
  const used = progress.embedRequestsUsed;
  if (used !== undefined) {
    if (!Number.isInteger(used) || used < 0 || used > 3) {
      throw new CheckpointValidationError('embed request budget must be an integer in 0..3');
    }
    if (used === previousUsed + 1) {
      if (previousUnresolved) {
        throw new CheckpointValidationError(
          'cannot reserve while the previous attempt is unresolved',
        );
      }
      if (progress.embedAttemptUnresolved !== true) {
        throw new CheckpointValidationError(
          'reserving an embed slot requires the unresolved marker',
        );
      }
    } else if (used === previousUsed) {
      if (progress.embedAttemptUnresolved === true) {
        throw new CheckpointValidationError('the unresolved marker requires a new reservation');
      }
    } else {
      throw new CheckpointValidationError('embed request budget must increase by exactly one');
    }
  } else if (progress.embedAttemptUnresolved === true) {
    throw new CheckpointValidationError('the unresolved marker requires a new reservation');
  }

  const effectiveUsed = used ?? previousUsed;
  if (progress.embedPostPagePending === true && effectiveUsed < 1) {
    throw new CheckpointValidationError('the post-page marker requires a reserved slot');
  }

  const previousSteps = existing?.completedSteps ?? [];
  const newlyCompleted = steps.filter((step) => !previousSteps.includes(step));
  const transientVideo = progress.igTransientVideo ?? existing?.igTransientVideo === true;

  if (progress.igTransientVideo !== undefined && typeof progress.igTransientVideo !== 'boolean') {
    throw new CheckpointValidationError('the transient video marker must be a boolean');
  }

  if (newlyCompleted.includes('caption')) {
    if (progress.transcriptStatus === 'processed') {
      throw new CheckpointValidationError('a caption checkpoint cannot record a final transcript');
    }
    if (progress.transcriptStatus === 'pending' && progress.igTransientVideo !== true) {
      throw new CheckpointValidationError(
        'a pending caption checkpoint requires the transient video marker',
      );
    }
    if (progress.transcriptStatus === 'skipped' && progress.igTransientVideo === true) {
      throw new CheckpointValidationError('a transient video cannot be committed as skipped');
    }
  }

  if (newlyCompleted.includes('transcript')) {
    if (progress.transcriptStatus !== 'processed') {
      throw new CheckpointValidationError('a transcript checkpoint must record processed');
    }
    if (transientVideo !== true) {
      throw new CheckpointValidationError('a transcript checkpoint requires the transient marker');
    }
  }

  if (newlyCompleted.includes('ocr')) {
    if (!steps.includes('caption')) {
      throw new CheckpointValidationError('ocr requires the caption checkpoint first');
    }
    if (
      progress.transcriptStatus !== 'processed' &&
      progress.transcriptStatus !== 'not_applicable'
    ) {
      throw new CheckpointValidationError('an ocr checkpoint needs a final transcript status');
    }
    if (transientVideo !== true) {
      throw new CheckpointValidationError('ocr requires the transient video marker');
    }
    if (progress.transcriptStatus === 'processed' && !steps.includes('transcript')) {
      throw new CheckpointValidationError('processed audio requires the transcript checkpoint');
    }
  }

  if (transientVideo === true && progress.transcriptStatus === 'skipped') {
    throw new CheckpointValidationError('a transient video cannot be downgraded to skipped');
  }

  if (progress.stage !== undefined) {
    if (progress.stage.stage !== 'transcript' && progress.stage.stage !== 'ocr') {
      throw new CheckpointValidationError('unknown capture stage');
    }
    if (!Array.isArray(progress.stage.rows)) {
      throw new CheckpointValidationError('stage rows must be an array');
    }
    if (!newlyCompleted.includes(progress.stage.stage)) {
      throw new CheckpointValidationError('a stage payload requires the first step completion');
    }
  }

  for (const step of newlyCompleted) {
    if ((step === 'transcript' || step === 'ocr') && progress.stage?.stage !== step) {
      throw new CheckpointValidationError(`the ${step} step requires its stage payload`);
    }
  }

  const normalized: CaptureCheckpoint = {
    completedSteps: [...steps],
    transcriptStatus: transcript.data,
  };
  if (progress.title !== undefined) normalized.title = progress.title;
  if (progress.caption !== undefined) normalized.caption = progress.caption;
  if (used !== undefined) normalized.embedRequestsUsed = used;
  if (progress.embedAttemptUnresolved !== undefined) {
    normalized.embedAttemptUnresolved = progress.embedAttemptUnresolved;
  }
  if (progress.embedPostPagePending !== undefined) {
    normalized.embedPostPagePending = progress.embedPostPagePending;
  }
  if (progress.igTransientVideo !== undefined) {
    normalized.igTransientVideo = progress.igTransientVideo;
  }
  if (progress.stage !== undefined) normalized.stage = progress.stage;
  return normalized;
}

/** Terminal states stay caption/transcript/OCR-shaped; only the budget carries over. */
function terminalCaptureState(
  item: SavedItem | null,
  completedSteps: readonly CaptureStep[],
  failureReason: string | null,
): CaptureState {
  const state: CaptureState = { completedSteps: [...completedSteps], failureReason };
  const used = item?.captureState?.embedRequestsUsed;
  if (used !== undefined) state.embedRequestsUsed = used;
  return state;
}

function isValidDone(item: SavedItem, mode: CaptureCompletionMode): boolean {
  const requirement = DONE_REQUIREMENTS[mode];
  if (!requirement) return false;
  const completed = item.captureState?.completedSteps ?? [];
  if (!requirement.steps.every((step) => completed.includes(step))) return false;
  return item.transcriptStatus === requirement.transcriptStatus;
}

function safeFailed(item: SavedItem | null): TerminalWrite {
  return {
    status: 'failed',
    statusReason: SAFE_FAILED_REASON,
    transcriptStatus: item?.transcriptStatus ?? 'pending',
    captureState: terminalCaptureState(
      item,
      item?.captureState?.completedSteps ?? [],
      CAPTURE_FAILED,
    ),
  };
}

function buildTerminal(item: SavedItem, outcome: CaptureOutcome): TerminalWrite {
  switch (outcome.kind) {
    case 'done': {
      if (!isValidDone(item, outcome.mode)) return safeFailed(item);
      return {
        status: 'done',
        statusReason: null,
        transcriptStatus: item.transcriptStatus,
        captureState: terminalCaptureState(item, item.captureState?.completedSteps ?? [], null),
      };
    }
    case 'needs_media':
    case 'failed': {
      const machine = typeof outcome.failureReason === 'string' ? outcome.failureReason.trim() : '';
      const userMessage =
        typeof outcome.statusReason === 'string' ? outcome.statusReason.trim() : '';
      if (machine.length === 0 || userMessage.length === 0) return safeFailed(item);
      return {
        status: outcome.kind,
        statusReason: userMessage,
        transcriptStatus: item.transcriptStatus,
        captureState: terminalCaptureState(item, item.captureState?.completedSteps ?? [], machine),
      };
    }
    default:
      return safeFailed(item);
  }
}

function targetOf(item: SavedItem): CaptureTarget {
  return { id: item.id, userId: item.userId, updatedAt: item.updatedAt };
}

/** Internal sentinel: stop the current drain without writing a terminal row. */
class DrainHalted extends Error {}

interface RetainedTerminal {
  target: CaptureTarget;
  terminal: TerminalWrite;
  invalid: boolean;
}

interface CleanupBlock {
  directory: string;
  terminal: TerminalWrite | null;
  target: CaptureTarget | null;
}

class SupabaseCaptureWorker implements CaptureWorker {
  private readonly reserved = new Set<string>();
  private readonly active = new Set<string>();
  private readonly retained = new Map<string, RetainedTerminal>();
  private readonly cleanupBlocked = new Map<string, CleanupBlock>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<void> | null = null;
  private draining = false;
  private pendingWake = false;
  private stopped = false;

  constructor(
    private readonly store: CaptureStore,
    private readonly runCapture: RunCapture,
    private readonly intervalMs: number,
    private readonly cleanup: (directory: string) => Promise<void>,
  ) {}

  reserve(itemId: string): void {
    this.reserved.add(itemId);
  }

  release(itemId: string): void {
    this.reserved.delete(itemId);
    this.wake();
  }

  wake(): void {
    if (this.stopped) return;
    if (this.draining) {
      this.pendingWake = true;
      return;
    }
    this.beginDrain();
  }

  start(): void {
    if (this.stopped || this.timer !== null) return;
    this.timer = setInterval(() => this.wake(), this.intervalMs);
    this.timer.unref?.();
    this.wake();
  }

  stop(): void {
    this.stopped = true;
    this.pendingWake = false;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async drain(): Promise<void> {
    if (this.stopped) {
      if (this.inFlight) await this.inFlight;
      return;
    }
    if (!this.draining && this.inFlight === null) this.beginDrain();
    while (this.inFlight) {
      await this.inFlight;
    }
  }

  private beginDrain(): void {
    this.draining = true;
    const run = this.doDrain()
      .catch((error: unknown) => {
        if (!(error instanceof DrainHalted)) logSwallowedError('drain', error);
      })
      .finally(() => {
        this.draining = false;
        this.inFlight = null;
        if (this.pendingWake && !this.stopped) {
          this.pendingWake = false;
          this.beginDrain();
        }
      });
    this.inFlight = run;
  }

  private async doDrain(): Promise<void> {
    if (this.stopped) return;
    await this.retryCleanupBlocks();
    if (this.stopped) return;
    const retried = await this.retryRetained();
    if (!retried || this.stopped) return;

    let afterId: string | null = null;
    for (;;) {
      if (this.stopped) return;
      const batch = await this.store.scanBatch(afterId, SCAN_BATCH_SIZE);
      if (batch.length === 0) return;

      for (const row of batch) {
        if (this.stopped) return;
        afterId = row.id;
        if (
          this.reserved.has(row.id) ||
          this.active.has(row.id) ||
          this.retained.has(row.id) ||
          this.cleanupBlocked.has(row.id)
        ) {
          continue;
        }
        await this.processRow(row);
      }

      if (batch.length < SCAN_BATCH_SIZE) return;
    }
  }

  private async retryCleanupBlocks(): Promise<void> {
    for (const [id, entry] of [...this.cleanupBlocked]) {
      if (this.stopped) return;
      try {
        await this.cleanup(entry.directory);
      } catch (error) {
        logSwallowedError('cleanup', error);
        continue;
      }

      this.cleanupBlocked.delete(id);
      if (entry.terminal !== null && entry.target !== null) {
        await this.writeTerminal(entry.target, entry.terminal, false);
      }
    }
  }

  private async retryRetained(): Promise<boolean> {
    for (const [id, entry] of [...this.retained]) {
      if (this.stopped) return false;
      try {
        if (entry.invalid) {
          await this.store.finishInvalid(entry.target, entry.terminal);
        } else {
          await this.store.finish(entry.target, entry.terminal);
        }
        this.retained.delete(id);
      } catch (error) {
        logSwallowedError('retry', error);
        // Keep the exact write and end this sweep before touching new work.
        return false;
      }
    }
    return true;
  }

  private async processRow(row: CaptureScanRow): Promise<void> {
    this.active.add(row.id);
    try {
      const claim =
        row.status === 'queued'
          ? await this.store.claimQueued(row)
          : await this.store.refreshProcessing(row);

      if (claim.kind === 'lost') return;
      if (claim.kind === 'invalid_state') {
        await this.writeTerminal(claim.target, safeFailed(null), true);
        return;
      }

      let current = claim.item;
      let lost = false;
      let storageFailure = false;

      const checkpoint = async (progress: CaptureCheckpoint): Promise<SavedItem> => {
        const validated = validateCheckpoint(progress, current.captureState);
        let updated: SavedItem | null;
        try {
          updated = await this.store.checkpoint(current, validated);
        } catch (error) {
          logSwallowedError('checkpoint', error);
          storageFailure = true;
          throw new CaptureStorageError('Checkpoint write failed', { cause: error });
        }
        if (updated === null) {
          lost = true;
          throw new ClaimLostError();
        }
        current = updated;
        return updated;
      };

      let outcome: CaptureOutcome;
      try {
        outcome = await this.runCapture(claim.item, checkpoint);
      } catch (error) {
        if (error instanceof CaptureCleanupPending) {
          const target = targetOf(current);
          const block: CleanupBlock = {
            directory: error.directory,
            terminal: null,
            target: null,
          };
          this.cleanupBlocked.set(current.id, block);

          let cleaned = false;
          try {
            await this.cleanup(error.directory);
            cleaned = true;
            this.cleanupBlocked.delete(current.id);
          } catch {
            // Keep the block; the next drain retries before any row work.
          }

          if (lost) return;
          if (error.outcome === null) {
            if (storageFailure) throw new DrainHalted();
            return;
          }

          const terminal = buildTerminal(current, error.outcome);
          if (error.outcome.kind === 'done' && !cleaned) {
            block.terminal = terminal;
            block.target = target;
            return;
          }

          await this.writeTerminal(target, terminal, false);
          return;
        }

        if (error instanceof ClaimLostError || lost) return;
        if (error instanceof CaptureStorageError || storageFailure) throw new DrainHalted();
        outcome = {
          kind: 'failed',
          failureReason: CAPTURE_FAILED,
          statusReason: SAFE_FAILED_REASON,
        };
      }

      if (lost) return;
      if (storageFailure) throw new DrainHalted();

      await this.writeTerminal(targetOf(current), buildTerminal(current, outcome), false);
    } finally {
      this.active.delete(row.id);
    }
  }

  private async writeTerminal(
    target: CaptureTarget,
    terminal: TerminalWrite,
    invalid: boolean,
  ): Promise<void> {
    try {
      if (invalid) {
        await this.store.finishInvalid(target, terminal);
      } else {
        await this.store.finish(target, terminal);
      }
    } catch (error) {
      logSwallowedError('terminal', error);
      this.retained.set(target.id, { target, terminal, invalid });
      throw new DrainHalted();
    }
  }
}

export function createCaptureWorker(deps: {
  store: CaptureStore;
  runCapture: RunCapture;
  intervalMs?: number;
  cleanup?: (directory: string) => Promise<void>;
}): CaptureWorker {
  return new SupabaseCaptureWorker(
    deps.store,
    deps.runCapture,
    deps.intervalMs ?? DEFAULT_INTERVAL_MS,
    deps.cleanup ?? cleanupInstagramAttempt,
  );
}

/**
 * Part 2 default runner: honest terminal failure until Part 3/4 supplies real
 * capture. It never checkpoints fabricated caption/transcript/OCR progress.
 */
export const defaultRunCapture: RunCapture = async (item) => {
  if (item.sourcePlatform === 'instagram' && !hasSupportedInstagramPath(item.sourceUrl)) {
    return {
      kind: 'failed',
      failureReason: 'unsupported_url',
      statusReason: 'Share a direct Instagram reel or post link and try again.',
    };
  }
  return {
    kind: 'failed',
    failureReason: 'capture_not_implemented',
    statusReason:
      'Capture processing is not available yet. Save the link again once capture is available.',
  };
};

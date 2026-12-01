import type { SavedItem } from '@magpie/shared';

import { ApiClientError } from '../lib/api-error';

export type SubmitFailure = 'invalid' | 'temporary' | 'unconfirmed' | 'auth';

export function isSubmitAbort(error: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (error instanceof Error && error.name === 'AbortError');
}

/**
 * Only the SPEC §5 pre-insert auth-unavailable 503 is safe to offer as a retry.
 * Every other 503 or transport failure may have reached the server, so it is
 * unconfirmed and must never be resent automatically.
 */
export function classifySubmitFailure(error: unknown): SubmitFailure {
  if (error instanceof ApiClientError) {
    if (error.code === 'VALIDATION_FAILED' && error.status === 400) return 'invalid';
    if (error.code === 'INTERNAL' && error.status === 503 && error.authUnavailable) {
      return 'temporary';
    }
    if (error.code === 'UNAUTHENTICATED') return 'auth';
  }
  return 'unconfirmed';
}

/** A close during the POST may leave a committed row even when no item id arrived. */
export function closeShouldReload(input: {
  readonly itemId: string | null;
  readonly submitAttempted: boolean;
}): boolean {
  return input.itemId !== null || input.submitAttempted;
}

export type TerminalNotice = {
  readonly saved: boolean;
  readonly failed: boolean;
  readonly speechSkipped: boolean;
};

export function terminalNotice(
  item: Pick<SavedItem, 'status' | 'transcriptStatus'>,
): TerminalNotice {
  return {
    saved: item.status === 'done',
    failed: item.status === 'needs_media' || item.status === 'failed',
    speechSkipped: item.status === 'done' && item.transcriptStatus === 'skipped',
  };
}

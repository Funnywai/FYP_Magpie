import type { ItemStatus } from '@magpie/shared';

import { ApiClientError } from '../lib/api-error';

export type DetailFailureOutcome = 'notFound' | 'stale' | 'error';

export function detailFailureOutcome(input: {
  readonly error: unknown;
  readonly routeId: string;
  readonly snapshotId: string | null;
}): DetailFailureOutcome {
  if (
    input.error instanceof ApiClientError &&
    (input.error.status === 404 || input.error.code === 'NOT_FOUND')
  ) {
    return 'notFound';
  }
  return input.snapshotId === input.routeId ? 'stale' : 'error';
}

export type CatchUpDecision = { readonly should: boolean; readonly key: string };

export function catchUpDecision(input: {
  readonly id: string;
  readonly detailStatus: ItemStatus;
  readonly homeStatus: ItemStatus;
  readonly lastKey: string | null;
  readonly detailTerminal: boolean;
}): CatchUpDecision {
  const key = `${input.id}:${input.detailStatus}`;
  return {
    key,
    should:
      input.detailTerminal && input.homeStatus !== input.detailStatus && input.lastKey !== key,
  };
}

export type DetailReadSource = 'tracker' | 'focus-fetch';

/**
 * A healthy tracked pending item is owned by the tracker. A terminal snapshot or
 * a tracker failure hands control back to the one-time focus read, so the
 * existing stale/error UI still has a path to appear.
 */
export function detailReadSource(input: {
  readonly tracked: boolean;
  readonly pending: boolean;
  readonly error: boolean;
}): DetailReadSource {
  return input.tracked && input.pending && !input.error ? 'tracker' : 'focus-fetch';
}

/** Manual refresh is only for untracked items and tracker-error recovery. */
export function showRefreshStatus(input: { readonly tracked: boolean; readonly error: boolean }): boolean {
  return !input.tracked || input.error;
}

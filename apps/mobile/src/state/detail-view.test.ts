import { describe, expect, it } from 'vitest';

import { ApiClientError } from '../lib/api-error';
import { catchUpDecision, detailFailureOutcome, detailReadSource, showRefreshStatus } from './detail-view';

const ITEM_ID = '7f3c1a2e-0000-4000-8000-000000000001';

describe('detailFailureOutcome', () => {
  it('maps a missing item to not-found without consulting the snapshot', () => {
    expect(
      detailFailureOutcome({
        error: new ApiClientError('NOT_FOUND', 'Item not found', 404),
        routeId: ITEM_ID,
        snapshotId: ITEM_ID,
      }),
    ).toBe('notFound');
  });

  it('recognises NOT_FOUND by code even without a status', () => {
    expect(
      detailFailureOutcome({
        error: new ApiClientError('NOT_FOUND', 'Item not found'),
        routeId: ITEM_ID,
        snapshotId: null,
      }),
    ).toBe('notFound');
  });

  it('keeps a matching prior snapshot visible when a refresh fails', () => {
    expect(
      detailFailureOutcome({
        error: new ApiClientError('NETWORK', 'Network request failed'),
        routeId: ITEM_ID,
        snapshotId: ITEM_ID,
      }),
    ).toBe('stale');
  });

  it('shows an error when there is no snapshot for this route', () => {
    expect(
      detailFailureOutcome({
        error: new Error('boom'),
        routeId: ITEM_ID,
        snapshotId: null,
      }),
    ).toBe('error');
    expect(
      detailFailureOutcome({
        error: new Error('boom'),
        routeId: ITEM_ID,
        snapshotId: 'another-item',
      }),
    ).toBe('error');
  });
});

describe('catchUpDecision', () => {
  it('asks Home to reload once for a new terminal status', () => {
    expect(
      catchUpDecision({
        id: ITEM_ID,
        detailStatus: 'done',
        homeStatus: 'processing',
        lastKey: null,
        detailTerminal: true,
      }),
    ).toEqual({ should: true, key: `${ITEM_ID}:done` });
  });

  it('does not reload when the Home row already has that status', () => {
    expect(
      catchUpDecision({
        id: ITEM_ID,
        detailStatus: 'needs_media',
        homeStatus: 'needs_media',
        lastKey: null,
        detailTerminal: true,
      }).should,
    ).toBe(false);
  });

  it('does not reload the same terminal transition twice', () => {
    expect(
      catchUpDecision({
        id: ITEM_ID,
        detailStatus: 'failed',
        homeStatus: 'processing',
        lastKey: `${ITEM_ID}:failed`,
        detailTerminal: true,
      }).should,
    ).toBe(false);
  });

  it('does not catch up while the item is still processing', () => {
    expect(
      catchUpDecision({
        id: ITEM_ID,
        detailStatus: 'processing',
        homeStatus: 'queued',
        lastKey: null,
        detailTerminal: false,
      }).should,
    ).toBe(false);
  });
});

describe('detailReadSource', () => {
  it('lets a healthy pending tracker own the read', () => {
    expect(detailReadSource({ tracked: true, pending: true, error: false })).toBe('tracker');
  });

  it('returns a terminal tracked item to the one-time focus read', () => {
    expect(detailReadSource({ tracked: true, pending: false, error: false })).toBe('focus-fetch');
  });

  it('returns a failing tracker to the focus read for error recovery', () => {
    expect(detailReadSource({ tracked: true, pending: true, error: true })).toBe('focus-fetch');
  });

  it('keeps the focus read for an untracked item', () => {
    expect(detailReadSource({ tracked: false, pending: false, error: false })).toBe('focus-fetch');
    expect(detailReadSource({ tracked: false, pending: true, error: false })).toBe('focus-fetch');
  });
});

describe('showRefreshStatus', () => {
  it('hides manual refresh for a healthy tracked item', () => {
    expect(showRefreshStatus({ tracked: true, error: false })).toBe(false);
  });

  it('shows manual refresh for an untracked item', () => {
    expect(showRefreshStatus({ tracked: false, error: false })).toBe(true);
  });

  it('shows manual refresh once the tracker has failed', () => {
    expect(showRefreshStatus({ tracked: true, error: true })).toBe(true);
  });
});

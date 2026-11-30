import { describe, expect, it } from 'vitest';

import { ApiClientError } from '../lib/api-error';
import {
  classifySubmitFailure,
  closeShouldReload,
  isSubmitAbort,
  terminalNotice,
} from './share-flow';

describe('classifySubmitFailure', () => {
  it('keeps a 400 editable', () => {
    expect(
      classifySubmitFailure(
        new ApiClientError('VALIDATION_FAILED', 'A valid HTTP or HTTPS URL is required', 400),
      ),
    ).toBe('invalid');
  });

  it('offers a manual retry only for the pre-insert auth-unavailable 503', () => {
    const error = new ApiClientError('INTERNAL', 'Authentication temporarily unavailable', 503);

    expect(error.authUnavailable).toBe(true);
    expect(classifySubmitFailure(error)).toBe('temporary');
  });

  it('treats a generic JSON 503 as unconfirmed, never retryable', () => {
    const error = new ApiClientError('INTERNAL', 'Service unavailable', 503);

    expect(error.authUnavailable).toBe(false);
    expect(classifySubmitFailure(error)).toBe('unconfirmed');
  });

  it('treats a non-JSON 503 as unconfirmed, never retryable', () => {
    const error = new ApiClientError('INTERNAL', 'Request failed', 503);

    expect(error.authUnavailable).toBe(false);
    expect(classifySubmitFailure(error)).toBe('unconfirmed');
  });

  it('treats a network failure as unconfirmed', () => {
    expect(classifySubmitFailure(new ApiClientError('NETWORK', 'Network request failed'))).toBe(
      'unconfirmed',
    );
  });

  it('leaves auth failures to the session mechanism', () => {
    expect(
      classifySubmitFailure(new ApiClientError('UNAUTHENTICATED', 'Session expired', 401)),
    ).toBe('auth');
  });

  it('treats an unknown error as unconfirmed', () => {
    expect(classifySubmitFailure(new Error('boom'))).toBe('unconfirmed');
  });
});

describe('isSubmitAbort', () => {
  it('recognises an aborted controller', () => {
    const controller = new AbortController();
    controller.abort();

    expect(isSubmitAbort(new Error('anything'), controller.signal)).toBe(true);
  });

  it('recognises an AbortError even before the signal flag is visible', () => {
    const error = Object.assign(new Error('aborted'), { name: 'AbortError' });

    expect(isSubmitAbort(error, new AbortController().signal)).toBe(true);
  });

  it('does not treat a normal failure as an abort', () => {
    expect(isSubmitAbort(new Error('network'), new AbortController().signal)).toBe(false);
  });
});

describe('closeShouldReload', () => {
  it('reloads when a close lands during an attempted submit with no item id yet', () => {
    expect(closeShouldReload({ itemId: null, submitAttempted: true })).toBe(true);
  });

  it('reloads when the server already returned an item id', () => {
    expect(closeShouldReload({ itemId: 'item-1', submitAttempted: true })).toBe(true);
  });

  it('does not reload when the sheet closes before any submit', () => {
    expect(closeShouldReload({ itemId: null, submitAttempted: false })).toBe(false);
  });
});

describe('terminalNotice', () => {
  it('shows the saved notice for a done item', () => {
    expect(terminalNotice({ status: 'done', transcriptStatus: 'processed' })).toEqual({
      saved: true,
      failed: false,
      speechSkipped: false,
    });
  });

  it('adds the skipped-speech notice to terminal done', () => {
    expect(terminalNotice({ status: 'done', transcriptStatus: 'skipped' })).toEqual({
      saved: true,
      failed: false,
      speechSkipped: true,
    });
  });

  it.each(['needs_media', 'failed'] as const)('shows failure copy for %s', (status) => {
    expect(terminalNotice({ status, transcriptStatus: 'pending' })).toEqual({
      saved: false,
      failed: true,
      speechSkipped: false,
    });
  });
});

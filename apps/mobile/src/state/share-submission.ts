import type { CaptureRequest, CaptureResponse } from '@magpie/shared';

import { ApiClientError } from '../lib/api-error';
import {
  newSubmissionId,
  type PendingSubmission,
  type SubmissionStore,
} from './submission-store-core';

export class SubmissionPersistenceError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'SubmissionPersistenceError';
  }
}

export interface SubmitCapture {
  (request: CaptureRequest, signal?: AbortSignal): Promise<CaptureResponse>;
}

export interface SubmitWithIdentityOptions {
  userId: string;
  url: string;
  store: SubmissionStore;
  submit: SubmitCapture;
  createId?: () => string;
  signal?: AbortSignal;
}

function isDefinitiveRejection(error: unknown): boolean {
  return (
    error instanceof ApiClientError &&
    error.code === 'VALIDATION_FAILED' &&
    error.status === 400
  );
}

/**
 * Persists one submissionId per account-scoped logical save before POSTing.
 * An ambiguous outcome keeps the record so a retry or reopen reuses the same
 * server-side identity. A confirmed save clears it only when it is still the
 * current record, so an older completion cannot clear a newer draft.
 */
export async function submitCaptureWithIdentity(
  options: SubmitWithIdentityOptions,
): Promise<CaptureResponse> {
  const { userId, url, store, submit, signal } = options;
  const createId = options.createId ?? newSubmissionId;

  let pending: PendingSubmission | null;
  try {
    pending = await store.read(userId);
  } catch (error) {
    throw new SubmissionPersistenceError('Could not read the pending submission', {
      cause: error,
    });
  }

  if (pending === null || pending.url !== url) {
    const next = { submissionId: createId(), url };
    try {
      await store.write(userId, next);
    } catch (error) {
      throw new SubmissionPersistenceError('Could not persist the submission id', {
        cause: error,
      });
    }
    pending = next;
  }

  const submissionId = pending.submissionId;
  let response: CaptureResponse;
  try {
    response = await submit({ url, submissionId }, signal);
  } catch (error) {
    if (isDefinitiveRejection(error)) {
      await store.clear(userId, submissionId).catch((clearError: unknown) => {
        console.warn(
          '[share-submission] clearing a rejected submission failed:',
          clearError instanceof Error ? clearError.name : 'unknown',
        );
      });
    }
    throw error;
  }

  // Mark the acknowledgement before clearing so a failed removal cannot make
  // the next deliberate save reuse this id.
  await store.confirm(userId, submissionId).catch((confirmError: unknown) => {
    console.warn(
      '[share-submission] marking a confirmed submission failed:',
      confirmError instanceof Error ? confirmError.name : 'unknown',
    );
  });
  await store.clear(userId, submissionId).catch((clearError: unknown) => {
    console.warn(
      '[share-submission] clearing a confirmed submission failed:',
      clearError instanceof Error ? clearError.name : 'unknown',
    );
  });
  return response;
}

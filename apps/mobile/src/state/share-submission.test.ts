import type { CaptureRequest, CaptureResponse } from '@magpie/shared';
import { describe, expect, it, vi } from 'vitest';

import { SubmissionPersistenceError, submitCaptureWithIdentity } from './share-submission';
import {
  createSubmissionStore,
  newSubmissionId,
  type SubmissionKeyValue,
} from './submission-store-core';

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const ITEM_1 = '33333333-3333-4333-8333-333333333333';
const ITEM_2 = '44444444-4444-4444-8444-444444444444';
const SUBMISSION_1 = '55555555-5555-4555-8555-555555555555';
const SUBMISSION_2 = '66666666-6666-4666-8666-666666666666';
const URL_A = 'https://www.instagram.com/reel/aaa';
const URL_B = 'https://www.instagram.com/reel/bbb';

class MemoryKeyValue implements SubmissionKeyValue {
  readonly values = new Map<string, string>();
  failGet = false;
  failSet = false;
  failRemove = false;
  removeCalls = 0;
  setGate: Promise<void> | null = null;
  onSet: (() => void) | null = null;

  async get(key: string): Promise<string | null> {
    if (this.failGet) throw new Error('storage read failed');
    return this.values.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<void> {
    this.onSet?.();
    if (this.setGate !== null) await this.setGate;
    if (this.failSet) throw new Error('storage write failed');
    this.values.set(key, value);
  }

  async remove(key: string): Promise<void> {
    this.removeCalls += 1;
    if (this.failRemove) throw new Error('storage remove failed');
    this.values.delete(key);
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function queued(itemId = ITEM_1): CaptureResponse {
  return { itemId, status: 'queued' };
}

function recorder(
  respond: (request: CaptureRequest) => Promise<CaptureResponse> = async () => queued(),
) {
  const calls: CaptureRequest[] = [];
  const submit = vi.fn(async (request: CaptureRequest) => {
    calls.push(request);
    return respond(request);
  });
  return { calls, submit };
}

describe('submitCaptureWithIdentity', () => {
  it('does not POST until the submission id is durably written', async () => {
    const keyValue = new MemoryKeyValue();
    const gate = deferred<void>();
    const entered = deferred<void>();
    keyValue.setGate = gate.promise;
    keyValue.onSet = () => entered.resolve();
    const store = createSubmissionStore(keyValue);
    const { calls, submit } = recorder();

    const pending = submitCaptureWithIdentity({
      userId: USER_A,
      url: URL_A,
      store,
      submit,
      createId: () => SUBMISSION_1,
    });

    await entered.promise;
    expect(calls).toHaveLength(0);

    gate.resolve();
    await expect(pending).resolves.toEqual(queued());
    expect(calls).toEqual([{ url: URL_A, submissionId: SUBMISSION_1 }]);
    await expect(store.read(USER_A)).resolves.toBeNull();
  });

  it('does not POST when persistence fails', async () => {
    const keyValue = new MemoryKeyValue();
    keyValue.failSet = true;
    const store = createSubmissionStore(keyValue);
    const { calls, submit } = recorder();

    await expect(
      submitCaptureWithIdentity({
        userId: USER_A,
        url: URL_A,
        store,
        submit,
        createId: () => SUBMISSION_1,
      }),
    ).rejects.toBeInstanceOf(SubmissionPersistenceError);

    expect(calls).toHaveLength(0);
    await expect(store.read(USER_A)).resolves.toBeNull();
  });

  it('does not POST when the pending record cannot be read', async () => {
    const keyValue = new MemoryKeyValue();
    keyValue.failGet = true;
    const store = createSubmissionStore(keyValue);
    const { calls, submit } = recorder();

    await expect(
      submitCaptureWithIdentity({
        userId: USER_A,
        url: URL_A,
        store,
        submit,
        createId: () => SUBMISSION_1,
      }),
    ).rejects.toBeInstanceOf(SubmissionPersistenceError);

    expect(calls).toHaveLength(0);
  });

  it('reuses one submission id after an unconfirmed response and reopen', async () => {
    const keyValue = new MemoryKeyValue();
    const store = createSubmissionStore(keyValue);
    const first = recorder(async () => {
      throw new Error('response lost');
    });

    await expect(
      submitCaptureWithIdentity({
        userId: USER_A,
        url: URL_A,
        store,
        submit: first.submit,
        createId: () => SUBMISSION_1,
      }),
    ).rejects.toThrow('response lost');

    const reopenedStore = createSubmissionStore(keyValue);
    const second = recorder();
    await expect(
      submitCaptureWithIdentity({
        userId: USER_A,
        url: URL_A,
        store: reopenedStore,
        submit: second.submit,
        createId: () => SUBMISSION_2,
      }),
    ).resolves.toEqual(queued());

    expect(first.calls).toEqual([{ url: URL_A, submissionId: SUBMISSION_1 }]);
    expect(second.calls).toEqual([{ url: URL_A, submissionId: SUBMISSION_1 }]);
    await expect(reopenedStore.read(USER_A)).resolves.toBeNull();
  });

  it('reuses a persisted id when the sheet is reopened', async () => {
    const keyValue = new MemoryKeyValue();
    const store = createSubmissionStore(keyValue);
    await store.write(USER_A, { submissionId: SUBMISSION_1, url: URL_A });
    const { calls, submit } = recorder();

    await submitCaptureWithIdentity({
      userId: USER_A,
      url: URL_A,
      store,
      submit,
      createId: () => SUBMISSION_2,
    });

    expect(calls).toEqual([{ url: URL_A, submissionId: SUBMISSION_1 }]);
  });

  it('uses a new id for a deliberate new save after a confirmed one', async () => {
    const keyValue = new MemoryKeyValue();
    const store = createSubmissionStore(keyValue);
    const first = recorder(async () => queued(ITEM_1));
    const second = recorder(async () => queued(ITEM_2));

    await submitCaptureWithIdentity({
      userId: USER_A,
      url: URL_A,
      store,
      submit: first.submit,
      createId: () => SUBMISSION_1,
    });
    await submitCaptureWithIdentity({
      userId: USER_A,
      url: URL_A,
      store,
      submit: second.submit,
      createId: () => SUBMISSION_2,
    });

    expect(first.calls[0]?.submissionId).toBe(SUBMISSION_1);
    expect(second.calls[0]?.submissionId).toBe(SUBMISSION_2);
  });

  it('uses a fresh durably persisted id after a confirmed save whose removal fails', async () => {
    const keyValue = new MemoryKeyValue();
    keyValue.failRemove = true;
    const store = createSubmissionStore(keyValue);
    const first = recorder(async () => queued(ITEM_1));

    await expect(
      submitCaptureWithIdentity({
        userId: USER_A,
        url: URL_A,
        store,
        submit: first.submit,
        createId: () => SUBMISSION_1,
      }),
    ).resolves.toEqual(queued(ITEM_1));
    expect(first.calls).toEqual([{ url: URL_A, submissionId: SUBMISSION_1 }]);
    expect(keyValue.removeCalls).toBe(1);

    const reopenedStore = createSubmissionStore(keyValue);
    const second = recorder(async (request) => {
      await expect(reopenedStore.read(USER_A)).resolves.toEqual({
        submissionId: request.submissionId,
        url: URL_A,
      });
      return queued(ITEM_2);
    });
    await expect(
      submitCaptureWithIdentity({
        userId: USER_A,
        url: URL_A,
        store: reopenedStore,
        submit: second.submit,
        createId: () => SUBMISSION_2,
      }),
    ).resolves.toEqual(queued(ITEM_2));

    expect(keyValue.removeCalls).toBe(2);
    expect(second.calls).toHaveLength(1);
    expect(second.calls[0]?.submissionId).toBe(SUBMISSION_2);
    expect(second.calls[0]?.submissionId).not.toBe(SUBMISSION_1);
  });

  it('keeps a newer draft when an older completion clears its own id', async () => {
    const keyValue = new MemoryKeyValue();
    const store = createSubmissionStore(keyValue);
    const gate = deferred<CaptureResponse>();
    const entered = deferred<void>();
    const calls: CaptureRequest[] = [];
    const submit = vi.fn(async (request: CaptureRequest) => {
      calls.push(request);
      entered.resolve();
      return gate.promise;
    });

    const older = submitCaptureWithIdentity({
      userId: USER_A,
      url: URL_A,
      store,
      submit,
      createId: () => SUBMISSION_1,
    });
    await entered.promise;
    expect(calls).toEqual([{ url: URL_A, submissionId: SUBMISSION_1 }]);

    await store.write(USER_A, { submissionId: SUBMISSION_2, url: URL_B });
    gate.resolve(queued(ITEM_1));
    await older;

    await expect(store.read(USER_A)).resolves.toEqual({
      submissionId: SUBMISSION_2,
      url: URL_B,
    });
  });

  it('never clears or reads another account record', async () => {
    const keyValue = new MemoryKeyValue();
    const store = createSubmissionStore(keyValue);
    await store.write(USER_B, { submissionId: SUBMISSION_2, url: URL_B });
    await store.clear(USER_A, SUBMISSION_2);
    await expect(store.read(USER_B)).resolves.toEqual({
      submissionId: SUBMISSION_2,
      url: URL_B,
    });

    const { submit } = recorder();
    await submitCaptureWithIdentity({
      userId: USER_A,
      url: URL_A,
      store,
      submit,
      createId: () => SUBMISSION_1,
    });
    await expect(store.read(USER_B)).resolves.toEqual({
      submissionId: SUBMISSION_2,
      url: URL_B,
    });
  });
});

describe('newSubmissionId', () => {
  it('returns a UUID the server schema accepts', () => {
    expect(newSubmissionId()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
  });
});

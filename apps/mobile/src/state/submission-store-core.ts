import { captureRequestSchema, uuidSchema } from '@magpie/shared';

export interface PendingSubmission {
  submissionId: string;
  url: string;
}

interface StoredSubmission extends PendingSubmission {
  confirmed?: true;
}

export interface SubmissionStore {
  read(userId: string): Promise<PendingSubmission | null>;
  write(userId: string, pending: PendingSubmission): Promise<void>;
  /** Marks the matching record confirmed; a newer draft is untouched. */
  confirm(userId: string, submissionId: string): Promise<void>;
  /** Removes only when the stored id still matches; a newer draft is untouched. */
  clear(userId: string, submissionId: string): Promise<void>;
}

export interface SubmissionKeyValue {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

const KEY_PREFIX = 'magpie.submission.';

function keyFor(userId: string): string {
  return `${KEY_PREFIX}${userId}`;
}

function parseStored(raw: string | null): StoredSubmission | null {
  if (raw === null) return null;

  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;

  const record = value as { submissionId?: unknown; url?: unknown; confirmed?: unknown };
  if (record.confirmed !== undefined && typeof record.confirmed !== 'boolean') return null;
  const id = uuidSchema.safeParse(record.submissionId);
  const request = captureRequestSchema.safeParse({ url: record.url });
  if (!id.success || !request.success) return null;

  const stored: StoredSubmission = { submissionId: id.data, url: request.data.url };
  if (record.confirmed === true) stored.confirmed = true;
  return stored;
}

export function createSubmissionStore(keyValue: SubmissionKeyValue): SubmissionStore {
  const locks = new Map<string, Promise<unknown>>();

  const serialized = <T>(userId: string, operation: () => Promise<T>): Promise<T> => {
    const previous = locks.get(userId) ?? Promise.resolve();
    const next = previous.then(operation, operation);
    locks.set(
      userId,
      next.catch(() => undefined),
    );
    return next;
  };

  return {
    read(userId) {
      return serialized(userId, async () => {
        const stored = parseStored(await keyValue.get(keyFor(userId)));
        return stored?.confirmed === true ? null : stored;
      });
    },

    write(userId, pending) {
      return serialized(userId, async () => {
        await keyValue.set(keyFor(userId), JSON.stringify(pending));
      });
    },

    confirm(userId, submissionId) {
      return serialized(userId, async () => {
        const current = parseStored(await keyValue.get(keyFor(userId)));
        if (current?.submissionId !== submissionId || current.confirmed === true) return;
        await keyValue.set(keyFor(userId), JSON.stringify({ ...current, confirmed: true }));
      });
    },

    clear(userId, submissionId) {
      return serialized(userId, async () => {
        const current = parseStored(await keyValue.get(keyFor(userId)));
        if (current?.submissionId === submissionId) {
          await keyValue.remove(keyFor(userId));
        }
      });
    },
  };
}

export function newSubmissionId(): string {
  const cryptoApi = globalThis.crypto as
    | { randomUUID?: () => string; getRandomValues?: (values: Uint8Array) => Uint8Array }
    | undefined;

  if (typeof cryptoApi?.randomUUID === 'function') return cryptoApi.randomUUID();

  const bytes = new Uint8Array(16);
  if (typeof cryptoApi?.getRandomValues === 'function') {
    cryptoApi.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }

  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;

  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

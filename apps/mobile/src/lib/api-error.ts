import type { ApiErrorCode } from '@magpie/shared';

/** SPEC §5: only this exact 503 happens before the capture insert. */
export const AUTH_UNAVAILABLE_MESSAGE = 'Authentication temporarily unavailable';

export type ApiClientErrorCode = ApiErrorCode | 'NETWORK' | 'INVALID_RESPONSE';

export class ApiClientError extends Error {
  /** True only for the SPEC §5 pre-insert auth-unavailable 503. */
  readonly authUnavailable: boolean;

  constructor(
    readonly code: ApiClientErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'ApiClientError';
    this.authUnavailable = status === 503 && message === AUTH_UNAVAILABLE_MESSAGE;
  }
}

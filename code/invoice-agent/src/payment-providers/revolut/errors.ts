import { RevolutClientError } from './client.js';
import type { RevolutDraftErrorCode } from './contracts.js';

export class RevolutDraftError extends Error {
  constructor(
    public readonly code: RevolutDraftErrorCode,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'RevolutDraftError';
  }
}

export function mapClientError(
  error: unknown,
  fallback: RevolutDraftErrorCode = 'revolut_provider_error',
): RevolutDraftError {
  if (!(error instanceof RevolutClientError)) {
    return new RevolutDraftError(fallback, 'Revolut operation failed');
  }
  if (error.kind === 'auth') return new RevolutDraftError('revolut_auth_unavailable', 'Revolut authentication is unavailable');
  if (error.kind === 'rate_limit') return new RevolutDraftError('rate_limited', 'Revolut rate limit was reached');
  return new RevolutDraftError(
    fallback,
    error.details?.message ?? 'Revolut provider operation failed',
    {
      ...(error.status ? { providerStatus: error.status } : {}),
      ...(error.details?.invalidFields
        ? { invalidFields: error.details.invalidFields }
        : {}),
    },
  );
}

export async function safeProviderRead<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof RevolutDraftError) throw error;
    throw mapClientError(error);
  }
}

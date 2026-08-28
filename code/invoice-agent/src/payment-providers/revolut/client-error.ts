export interface RevolutProviderErrorDetails {
  message?: string;
  invalidFields?: string[];
}

export class RevolutClientError extends Error {
  constructor(
    public readonly kind: 'auth' | 'rate_limit' | 'provider',
    message: string,
    public readonly status?: number,
    public readonly definitive = true,
    public readonly outcomeUnknown = false,
    public readonly details?: RevolutProviderErrorDetails,
  ) {
    super(message);
    this.name = 'RevolutClientError';
  }
}

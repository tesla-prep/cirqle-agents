import type { WiseDraftConfig } from './config.js';
import { readWiseToken } from './config.js';
import { replaceControlCharacters } from '../shared/text.js';

export type WiseClientErrorKind = 'auth' | 'rate_limit' | 'provider';

export interface WiseProviderErrorDetails {
  message?: string;
  invalidFields?: string[];
}

export class WiseClientError extends Error {
  constructor(
    public readonly kind: WiseClientErrorKind,
    message: string,
    public readonly status?: number,
    public readonly definitive = false,
    public readonly outcomeUnknown = false,
    public readonly details?: WiseProviderErrorDetails,
  ) {
    super(message);
    this.name = 'WiseClientError';
  }
}

export type WiseRecord = Record<string, unknown>;

export interface WiseQuote {
  id: string;
  profileId?: string | undefined;
  sourceCurrency?: string | undefined;
  targetCurrency?: string | undefined;
  sourceAmount?: string | undefined;
  targetAmount?: string | undefined;
  targetAccount?: string | undefined;
  expiresAt?: string | undefined;
  fee?: string | undefined;
  raw: WiseRecord;
}

export interface WiseRecipient {
  id: string;
  name: string;
  active: boolean;
  raw: WiseRecord;
}

export interface WiseTransfer {
  id: string;
  profileId?: string | undefined;
  targetAccount: string;
  quoteId: string;
  status: string;
  reference: string;
  sourceCurrency: string;
  sourceValue: string;
  targetCurrency: string;
  targetValue: string;
  customerTransactionId: string;
  payinSessionId?: string | undefined;
  raw: WiseRecord;
}

function record(value: unknown): WiseRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as WiseRecord : {};
}

function text(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const normalized = String(value).trim();
  return normalized || undefined;
}

function invalidSuccessResponse(outcomeUnknown: boolean): never {
  throw new WiseClientError(
    'provider',
    'Wise returned an invalid success response',
    undefined,
    !outcomeUnknown,
    outcomeUnknown,
  );
}

function requiredText(outcomeUnknown: boolean, ...values: unknown[]): string {
  for (const value of values) {
    const normalized = text(value);
    if (normalized) return normalized;
  }
  return invalidSuccessResponse(outcomeUnknown);
}

function records(value: unknown, ...keys: string[]): WiseRecord[] {
  if (Array.isArray(value)) return value.map(record);
  const body = record(value);
  for (const key of keys) {
    if (Array.isArray(body[key])) return (body[key] as unknown[]).map(record);
  }
  return [];
}

const ERROR_MESSAGE_KEYS = ['message', 'error', 'detail', 'description'] as const;
const WISE_FIELD_NAMES: Readonly<Record<string, string>> = {
  iban: 'iban',
  bic: 'bicSwift',
  swiftcode: 'bicSwift',
  accountnumber: 'accountNumber',
  abartn: 'routingCode',
  routingnumber: 'routingCode',
  sortcode: 'routingCode',
  accounttype: 'paymentRecipientAccountType',
  email: 'paymentRecipientEmail',
  firstline: 'paymentRecipientAddressLine1',
  city: 'paymentRecipientAddressCity',
  state: 'paymentRecipientAddressState',
  postcode: 'paymentRecipientAddressPostCode',
  country: 'paymentRecipientAddressCountry',
};

function boundedErrorText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = replaceControlCharacters(value).replace(/\s+/g, ' ').trim();
  return normalized ? normalized.slice(0, 1_000) : undefined;
}

export function wiseProviderErrorDetails(rawBody: string): WiseProviderErrorDetails | undefined {
  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    if (/^\s*[[{]/.test(rawBody)) return undefined;
    const message = boundedErrorText(rawBody);
    return message ? { message } : undefined;
  }
  const root = record(body);
  const errors = Array.isArray(root.errors) ? root.errors.map(record) : [];
  const messages = [root, ...errors].flatMap(error => ERROR_MESSAGE_KEYS
    .map(key => boundedErrorText(error[key]))
    .filter((value): value is string => Boolean(value)));
  const providerPaths = errors.flatMap(error => ['path', 'field', 'key']
    .map(key => boundedErrorText(error[key]))
    .filter((value): value is string => Boolean(value)));
  const invalidFields = providerPaths.length > 0
    ? [...new Set(providerPaths.map(path => {
        const leaf = path.replace(/^details\./i, '').replace(/[^a-z0-9]/gi, '').toLowerCase();
        return WISE_FIELD_NAMES[leaf] ?? path;
      }))]
    : [...new Set(Object.entries(WISE_FIELD_NAMES)
        .filter(([providerField]) => JSON.stringify(body).toLowerCase().includes(providerField))
        .map(([, invoiceField]) => invoiceField))];
  const message = [...new Set(messages)].join('; ').slice(0, 1_000) || undefined;
  return message || invalidFields.length > 0
    ? { ...(message ? { message } : {}), ...(invalidFields.length > 0 ? { invalidFields } : {}) }
    : undefined;
}

export class WiseClient {
  private token?: string;
  private nextRequestAt = 0;
  private rateQueue: Promise<void> = Promise.resolve();

  constructor(private readonly config: WiseDraftConfig) {}

  async listProfiles(): Promise<WiseRecord[]> {
    // v1 omits profiles the token can otherwise use, so the configured profile
    // would fail its existence check while its balances read back fine.
    return records(await this.request('GET', '/v2/profiles'));
  }

  async listBalances(profileId: string): Promise<WiseRecord[]> {
    return records(
      await this.request('GET', `/v4/profiles/${encodeURIComponent(profileId)}/balances?types=STANDARD`),
      'balances',
    );
  }

  async listRecipients(profileId: string, currency: string): Promise<WiseRecipient[]> {
    const query = new URLSearchParams({ profileId, currency, size: '1000' });
    return records(await this.request('GET', `/v2/accounts?${query.toString()}`), 'content')
      .map(row => this.parseRecipient(row));
  }

  async getRecipient(id: string): Promise<WiseRecipient> {
    return this.parseRecipient(await this.request('GET', `/v2/accounts/${encodeURIComponent(id)}`));
  }

  async createRecipient(request: WiseRecord): Promise<WiseRecipient> {
    return this.parseRecipient(await this.request('POST', '/v1/accounts', request), true);
  }

  async createQuote(profileId: string, request: WiseRecord): Promise<WiseQuote> {
    return this.parseQuote(await this.request(
      'POST',
      `/v3/profiles/${encodeURIComponent(profileId)}/quotes`,
      request,
    ));
  }

  async getQuote(profileId: string, quoteId: string): Promise<WiseQuote> {
    return this.parseQuote(await this.request(
      'GET',
      `/v3/profiles/${encodeURIComponent(profileId)}/quotes/${encodeURIComponent(quoteId)}`,
    ));
  }

  async getRecipientRequirements(quoteId: string): Promise<WiseRecord[]> {
    return records(await this.request(
      'GET',
      `/v1/quotes/${encodeURIComponent(quoteId)}/account-requirements`,
      undefined,
      { 'Accept-Minor-Version': '1' },
    ));
  }

  async refreshRecipientRequirements(
    quoteId: string,
    recipient: WiseRecord,
  ): Promise<WiseRecord[]> {
    return records(await this.request(
      'POST',
      `/v1/quotes/${encodeURIComponent(quoteId)}/account-requirements`,
      recipient,
      { 'Accept-Minor-Version': '1' },
      false,
    ));
  }

  async getTransferRequirements(request: WiseRecord): Promise<WiseRecord[]> {
    return records(await this.request(
      'POST',
      '/v1/transfer-requirements',
      request,
      {},
      false,
    ));
  }

  async createTransfer(request: WiseRecord): Promise<WiseTransfer> {
    return this.parseTransfer(await this.request('POST', '/v1/transfers', request), true);
  }

  async getTransfer(id: string): Promise<WiseTransfer> {
    return this.parseTransfer(await this.request('GET', `/v1/transfers/${encodeURIComponent(id)}`));
  }

  async listTransfers(profileId: string): Promise<WiseTransfer[]> {
    const query = new URLSearchParams({ profile: profileId, limit: '100' });
    return records(await this.request('GET', `/v1/transfers?${query.toString()}`), 'transfers')
      .map(row => this.parseTransfer(row));
  }

  private parseRecipient(value: unknown, outcomeUnknown = false): WiseRecipient {
    const row = record(value);
    const name = record(row.name);
    if (typeof row.active !== 'boolean') {
      invalidSuccessResponse(outcomeUnknown);
    }
    return {
      id: requiredText(outcomeUnknown, row.id),
      name: requiredText(outcomeUnknown, row.accountHolderName, name.fullName),
      active: row.active,
      raw: row,
    };
  }

  private parseQuote(value: unknown): WiseQuote {
    const row = record(value);
    const profile = record(row.profile);
    const paymentOptions = records(row.paymentOptions);
    const selectedOption = paymentOptions.find(option =>
      text(option.payIn)?.toUpperCase() === 'BALANCE' && option.disabled !== true,
    ) ?? paymentOptions[0] ?? {};
    const fee = record(selectedOption.fee);
    return {
      id: text(row.id) ?? '',
      profileId: text(row.profile) ?? text(profile.id),
      sourceCurrency: text(row.sourceCurrency),
      targetCurrency: text(row.targetCurrency),
      sourceAmount: text(row.sourceAmount),
      targetAmount: text(row.targetAmount),
      targetAccount: text(row.targetAccount),
      expiresAt: text(row.rateExpirationTime) ?? text(row.expirationTime),
      fee: text(fee.total) ?? text(fee.value) ?? text(selectedOption.fee),
      raw: row,
    };
  }

  private parseTransfer(value: unknown, outcomeUnknown = false): WiseTransfer {
    const row = record(value);
    const details = record(row.details);
    return {
      id: requiredText(outcomeUnknown, row.id),
      profileId: text(row.business) ?? text(row.profile),
      targetAccount: requiredText(outcomeUnknown, row.targetAccount),
      quoteId: requiredText(outcomeUnknown, row.quoteUuid, row.quote),
      status: requiredText(outcomeUnknown, row.status),
      reference: requiredText(outcomeUnknown, details.reference, row.reference),
      sourceCurrency: requiredText(outcomeUnknown, row.sourceCurrency),
      sourceValue: requiredText(outcomeUnknown, row.sourceValue),
      targetCurrency: requiredText(outcomeUnknown, row.targetCurrency),
      targetValue: requiredText(outcomeUnknown, row.targetValue),
      customerTransactionId: requiredText(outcomeUnknown, row.customerTransactionId),
      payinSessionId: text(row.payinSessionId),
      raw: row,
    };
  }

  private async request(
    method: 'GET' | 'POST',
    path: string,
    body?: object,
    extraHeaders: Record<string, string> = {},
    mutation = method === 'POST',
  ): Promise<unknown> {
    if (!this.token) this.token = await readWiseToken(this.config.tokenPath);
    await this.waitForRateSlot();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    let response: Response;
    try {
      response = await fetch(`${this.config.apiBaseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          accept: 'application/json',
          ...extraHeaders,
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
    } catch {
      throw new WiseClientError(
        'provider',
        'Wise request failed before a verifiable response',
        undefined,
        !mutation,
        mutation,
      );
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) {
      const details = wiseProviderErrorDetails((await response.text()).slice(0, 20_000));
      const kind = response.status === 401 || response.status === 403
        ? 'auth'
        : response.status === 429 ? 'rate_limit' : 'provider';
      const definitive = !mutation
        || (response.status >= 400
          && response.status < 500
          && response.status !== 408
          && response.status !== 409);
      throw new WiseClientError(
        kind,
        `Wise request failed with HTTP ${response.status}`,
        response.status,
        definitive,
        mutation && !definitive,
        details,
      );
    }
    try {
      return await response.json();
    } catch {
      throw new WiseClientError(
        'provider',
        'Wise returned an invalid success response',
        response.status,
        !mutation,
        mutation,
      );
    }
  }

  private async waitForRateSlot(): Promise<void> {
    const intervalMs = 1000 / this.config.requestsPerSecond;
    const queued = this.rateQueue.then(async () => {
      const delay = Math.max(0, this.nextRequestAt - Date.now());
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
      this.nextRequestAt = Date.now() + intervalMs;
    });
    this.rateQueue = queued.catch(() => undefined);
    await queued;
  }
}

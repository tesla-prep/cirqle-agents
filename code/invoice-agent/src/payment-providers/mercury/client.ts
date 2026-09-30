import type { MercuryDraftConfig } from './config.js';
import { readMercuryToken } from './config.js';
import { replaceControlCharacters } from '../shared/text.js';

export type MercuryClientErrorKind = 'auth' | 'rate_limit' | 'provider';

export interface MercuryProviderErrorDetails {
  message?: string;
  invalidFields?: string[];
}

export class MercuryClientError extends Error {
  constructor(
    public readonly kind: MercuryClientErrorKind,
    message: string,
    public readonly status?: number,
    public readonly definitive = false,
    public readonly outcomeUnknown = false,
    public readonly details?: MercuryProviderErrorDetails,
  ) {
    super(message);
    this.name = 'MercuryClientError';
  }
}

export type MercuryRecord = Record<string, unknown>;

export interface MercuryAccount {
  id: string;
  status?: string | undefined;
}

export interface MercuryRecipient {
  id: string;
  name?: string | undefined;
  status?: string | undefined;
  emails: string[];
  raw: MercuryRecord;
}

export interface MercuryApprovalRequest {
  id: string;
  accountId?: string | undefined;
  recipientId?: string | undefined;
  amount?: string | undefined;
  status?: string | undefined;
  externalMemo?: string | undefined;
  paymentMethod?: string | undefined;
  purposeCategory?: string | undefined;
  purposeAdditionalInfo?: string | undefined;
  idempotencyKey?: string | undefined;
  raw: MercuryRecord;
}

export interface CreateMercuryRecipientRequest {
  name: string;
  emails: string[];
  electronicRoutingInfo?: MercuryRecord;
  domesticWireRoutingInfo?: MercuryRecord;
}

export interface CreateMercuryApprovalRequest {
  amount: number;
  externalMemo: string;
  idempotencyKey: string;
  note: string;
  paymentMethod: 'ach' | 'domesticWire' | 'internationalWire';
  purpose?: { simple: { category: 'vendor'; additionalInfo: string } };
  recipientId: string;
}

function record(value: unknown): MercuryRecord {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as MercuryRecord
    : {};
}

function text(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const normalized = String(value).trim();
  return normalized || undefined;
}

function collection(value: unknown, ...keys: string[]): MercuryRecord[] {
  if (Array.isArray(value)) return value.map(record).filter(item => Object.keys(item).length > 0);
  const body = record(value);
  for (const key of keys) {
    if (Array.isArray(body[key])) return (body[key] as unknown[]).map(record);
  }
  return [];
}

const ERROR_MESSAGE_KEYS = ['message', 'error', 'detail', 'reason'] as const;
const MERCURY_FIELD_NAMES: Readonly<Record<string, string>> = {
  accountnumber: 'accountNumber',
  routingnumber: 'routingCode',
  electronicaccounttype: 'paymentRecipientAccountType',
  emails: 'paymentRecipientEmail',
  contactemail: 'paymentRecipientEmail',
  address1: 'paymentRecipientAddressLine1',
  city: 'paymentRecipientAddressCity',
  region: 'paymentRecipientAddressState',
  postalcode: 'paymentRecipientAddressPostCode',
  country: 'paymentRecipientAddressCountry',
  amount: 'amount',
  externalmemo: 'paymentReference',
};

function boundedErrorText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = replaceControlCharacters(value).replace(/\s+/g, ' ').trim();
  return normalized ? normalized.slice(0, 1_000) : undefined;
}

function mercuryProviderErrorDetails(rawBody: string): MercuryProviderErrorDetails | undefined {
  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    if (/^\s*[[{]/.test(rawBody)) return undefined;
    const message = boundedErrorText(rawBody);
    return message ? { message } : undefined;
  }
  const root = record(body);
  const messages = ERROR_MESSAGE_KEYS
    .map(key => boundedErrorText(root[key]))
    .filter((value): value is string => Boolean(value));
  const errors = Array.isArray(root.errors) ? root.errors : [];
  for (const error of errors.slice(0, 20)) {
    const errorRecord = record(error);
    for (const key of ERROR_MESSAGE_KEYS) {
      const message = boundedErrorText(errorRecord[key]);
      if (message) messages.push(message);
    }
  }
  const searchable = JSON.stringify(body).toLowerCase();
  const invalidFields = [...new Set(Object.entries(MERCURY_FIELD_NAMES)
    .filter(([providerField]) => searchable.includes(providerField))
    .map(([, invoiceField]) => invoiceField))];
  const message = [...new Set(messages)].join('; ').slice(0, 1_000) || undefined;
  return message || invalidFields.length > 0
    ? { ...(message ? { message } : {}), ...(invalidFields.length > 0 ? { invalidFields } : {}) }
    : undefined;
}

export class MercuryClient {
  private token?: string;
  private nextRequestAt = 0;
  private rateQueue: Promise<void> = Promise.resolve();

  constructor(private readonly config: MercuryDraftConfig) {}

  async listAccounts(): Promise<MercuryAccount[]> {
    return collection(await this.request('GET', '/accounts'), 'accounts')
      .map(row => ({ id: text(row.id) ?? '', status: text(row.status) }))
      .filter(account => account.id);
  }

  async listRecipients(): Promise<MercuryRecipient[]> {
    return collection(await this.request('GET', '/recipients'), 'recipients')
      .map(row => this.parseRecipient(row)).filter(recipient => recipient.id);
  }

  async getRecipient(id: string): Promise<MercuryRecipient> {
    return this.parseRecipient(await this.request('GET', `/recipient/${encodeURIComponent(id)}`));
  }

  async createRecipient(request: CreateMercuryRecipientRequest): Promise<MercuryRecipient> {
    return this.parseRecipient(await this.request('POST', '/recipients', request));
  }

  async listApprovalRequests(): Promise<MercuryApprovalRequest[]> {
    return collection(
      await this.request('GET', '/request-send-money'),
      'requests',
      'requestSendMoney',
      'requestSendMoneyRequests',
    ).map(row => this.parseApprovalRequest(row)).filter(request => request.id);
  }

  async getApprovalRequest(id: string): Promise<MercuryApprovalRequest> {
    return this.parseApprovalRequest(
      await this.request('GET', `/request-send-money/${encodeURIComponent(id)}`),
    );
  }

  // Mercury links the payment an approved request produced by its requestId.
  async listRequestTransactions(accountId: string, requestId: string): Promise<Array<{ status?: string | undefined }>> {
    const query = new URLSearchParams({ requestId });
    return collection(
      await this.request('GET', `/account/${encodeURIComponent(accountId)}/transactions?${query.toString()}`),
      'transactions',
    ).map(row => ({ status: text(row.status) }));
  }

  async createApprovalRequest(
    accountId: string,
    request: CreateMercuryApprovalRequest,
  ): Promise<MercuryApprovalRequest> {
    return this.parseApprovalRequest(await this.request(
      'POST',
      `/account/${encodeURIComponent(accountId)}/request-send-money`,
      request,
    ));
  }

  private parseRecipient(value: unknown): MercuryRecipient {
    const row = record(value);
    const data = Object.keys(record(row.recipient)).length > 0 ? record(row.recipient) : row;
    return {
      id: text(data.id) ?? '',
      name: text(data.name),
      status: text(data.status),
      emails: Array.isArray(data.emails) ? data.emails.map(text).filter((v): v is string => Boolean(v)) : [],
      raw: data,
    };
  }

  private parseApprovalRequest(value: unknown): MercuryApprovalRequest {
    const row = record(value);
    const nested = record(row.request);
    const data = Object.keys(nested).length > 0 ? nested : row;
    const recipient = record(data.recipient);
    const account = record(data.account);
    const amount = record(data.amount);
    const purpose = record(data.purpose);
    const simplePurpose = record(purpose.simple);
    return {
      id: text(data.requestId) ?? text(data.id) ?? '',
      accountId: text(data.accountId) ?? text(account.id),
      recipientId: text(data.recipientId) ?? text(recipient.id),
      amount: text(data.amount) ?? text(amount.amount),
      status: text(data.status),
      externalMemo: text(data.memo) ?? text(data.externalMemo),
      paymentMethod: text(data.paymentMethod),
      purposeCategory: text(simplePurpose.category),
      purposeAdditionalInfo: text(simplePurpose.additionalInfo),
      idempotencyKey: text(data.idempotencyKey),
      raw: data,
    };
  }

  private async request(method: 'GET' | 'POST', path: string, body?: object): Promise<unknown> {
    if (!this.token) this.token = await readMercuryToken(this.config.tokenPath);
    await this.waitForRateSlot();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    let response: Response;
    try {
      response = await fetch(`${this.config.apiBaseUrl}${path}`, {
        method,
        headers: {
          authorization: `Basic ${Buffer.from(`${this.token}:`).toString('base64')}`,
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
    } catch {
      throw new MercuryClientError(
        'provider',
        'Mercury request failed before a verifiable response',
        undefined,
        method === 'GET',
        method === 'POST',
      );
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) {
      const details = mercuryProviderErrorDetails((await response.text()).slice(0, 20_000));
      const kind = response.status === 401 || response.status === 403
        ? 'auth'
        : response.status === 429 ? 'rate_limit' : 'provider';
      const definitive = method === 'GET'
        || (response.status >= 400
          && response.status < 500
          && response.status !== 408
          && response.status !== 409);
      throw new MercuryClientError(
        kind,
        `Mercury request failed with HTTP ${response.status}`,
        response.status,
        definitive,
        method === 'POST' && !definitive,
        details,
      );
    }
    try {
      return await response.json();
    } catch {
      throw new MercuryClientError(
        'provider',
        'Mercury returned an invalid success response',
        response.status,
        method === 'GET',
        method === 'POST',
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

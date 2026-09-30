import {
  RevolutAuthenticator,
  loadRevolutDraftConfig,
  type RevolutDraftConfig,
} from './authentication.js';
import { RevolutClientError } from './client-error.js';
import { asRecord, collection, stringValue } from './provider-json.js';
import { replaceControlCharacters } from '../shared/text.js';
import type { RevolutRecipientType } from './contracts.js';

export type { RevolutDraftConfig } from './authentication.js';
export { RevolutClientError } from './client-error.js';

export interface RevolutAccount {
  id: string;
  currency: string;
  state?: string | undefined;
}

export interface RevolutPaymentMethod {
  id: string;
  currency: string;
  state?: string | undefined;
  bank_country?: string | undefined;
  iban?: string | undefined;
  bic?: string | undefined;
  account_no?: string | undefined;
  sort_code?: string | undefined;
  routing_number?: string | undefined;
  routing_code?: string | undefined;
  route?: string | undefined;
  [key: string]: unknown;
}

export interface RevolutCounterparty {
  id: string;
  name?: string | undefined;
  company_name?: string | undefined;
  profile_type?: string | undefined;
  state?: string | undefined;
  accounts?: RevolutPaymentMethod[] | undefined;
}

export interface RevolutCounterpartyCountry {
  country: string;
  currencies: string[];
}

export interface RevolutCounterpartyField {
  name: string;
  required: boolean;
  regex?: string | undefined;
  options?: Array<{
    value?: string | undefined;
    name?: string | undefined;
    label?: string | undefined;
    default?: boolean | undefined;
  }> | undefined;
}

export interface RevolutTransferReason {
  country?: string | undefined;
  currency?: string | undefined;
  code: string;
  description: string;
}

export interface RevolutPaymentDraft {
  id: string;
  title?: string | undefined;
  payments?: Array<{
    account_id?: string | undefined;
    receiver?: {
      counterparty_id?: string | undefined;
      account_id?: string | undefined;
    } | undefined;
    amount?: number | string | undefined;
    currency?: string | undefined;
    reference?: string | undefined;
    transfer_reason_code?: string | undefined;
    state?: string | undefined;
  }>;
}

export interface CreateRevolutCounterpartyRequest {
  profile_type: RevolutRecipientType;
  company_name?: string;
  individual_name?: {
    first_name: string;
    last_name: string;
  };
  bank_country: string;
  currency: string;
  [key: string]: unknown;
}

export interface CreateRevolutPaymentDraftRequest {
  title: string;
  payments: Array<{
    account_id: string;
    receiver: { counterparty_id: string; account_id: string };
    amount: number;
    currency: string;
    reference: string;
    transfer_reason_code?: string;
  }>;
}

const ERROR_MESSAGE_KEYS = ['message', 'error', 'detail', 'reason'] as const;
const REVOLUT_FIELD_NAMES: Readonly<Record<string, string>> = {
  profile_type: 'paymentRecipientType',
  company_name: 'paymentRecipientName',
  individual_name: 'individual_name',
  first_name: 'paymentRecipientFirstName',
  last_name: 'paymentRecipientLastName',
  address: 'address',
  iban: 'iban',
  bic: 'bicSwift',
  bic_swift: 'bicSwift',
  account_no: 'accountNumber',
  account_number: 'accountNumber',
  sort_code: 'routingCode',
  routing_number: 'routingCode',
  routing_code: 'routingCode',
  street_line1: 'paymentRecipientAddressLine1',
  city: 'paymentRecipientAddressCity',
  region: 'paymentRecipientAddressState',
  postcode: 'paymentRecipientAddressPostCode',
  country: 'paymentRecipientAddressCountry',
};

function boundedErrorText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = replaceControlCharacters(value).replace(/\s+/g, ' ').trim();
  return normalized ? normalized.slice(0, 1_000) : undefined;
}

export function revolutProviderErrorDetails(rawBody: string) {
  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    if (/^\s*[[{]/.test(rawBody)) return undefined;
    const message = boundedErrorText(rawBody);
    return message ? { message } : undefined;
  }
  const root = asRecord(body);
  const messages = ERROR_MESSAGE_KEYS
    .map((key) => boundedErrorText(root[key]))
    .filter((value): value is string => Boolean(value));
  for (const error of collection(root.errors).slice(0, 20)) {
    const errorRecord = asRecord(error);
    for (const key of ERROR_MESSAGE_KEYS) {
      const message = boundedErrorText(errorRecord[key]);
      if (message) messages.push(message);
    }
  }
  const providerPaths = [root, ...collection(root.errors)].flatMap(error => {
    const entry = asRecord(error);
    return ['path', 'field', 'key', 'parameter']
      .map(key => boundedErrorText(entry[key]))
      .filter((value): value is string => Boolean(value));
  });
  const invalidFields = providerPaths.length > 0
    ? [...new Set(providerPaths.map(path => {
        const normalized = path.replace(/^\/?(?:body[./])?/i, '');
        const leaf = normalized.split(/[./]/).at(-1)?.toLowerCase() ?? normalized;
        return REVOLUT_FIELD_NAMES[normalized.toLowerCase()]
          ?? REVOLUT_FIELD_NAMES[leaf]
          ?? normalized;
      }))]
    : [...new Set(Object.entries(REVOLUT_FIELD_NAMES)
        .filter(([providerField]) => JSON.stringify(body).toLowerCase().includes(providerField))
        .map(([, invoiceField]) => invoiceField))];
  const message = [...new Set(messages)].join('; ').slice(0, 1_000) || undefined;
  return message || invalidFields.length > 0
    ? {
        ...(message ? { message } : {}),
        ...(invalidFields.length > 0 ? { invalidFields } : {}),
      }
    : undefined;
}

export class RevolutClient {
  private readonly authenticator: RevolutAuthenticator;
  private nextRequestAt = 0;
  private rateQueue: Promise<void> = Promise.resolve();

  constructor(private readonly config: RevolutDraftConfig) {
    this.authenticator = new RevolutAuthenticator(config, () => this.waitForRateSlot());
  }

  async listAccounts(): Promise<RevolutAccount[]> {
    const body = await this.get('/accounts');
    return collection(body, 'accounts').map(item => {
      const row = asRecord(item);
      return {
        id: stringValue(row.id) ?? '',
        currency: stringValue(row.currency) ?? '',
        state: stringValue(row.state),
      };
    }).filter(item => item.id && item.currency);
  }

  async listCounterparties(filters: { name?: string; iban?: string; accountNo?: string; bic?: string; sortCode?: string }): Promise<RevolutCounterparty[]> {
    const query = new URLSearchParams({ limit: '1000' });
    if (filters.name) query.set('name', filters.name);
    if (filters.iban) query.set('iban', filters.iban);
    if (filters.accountNo) query.set('account_no', filters.accountNo);
    if (filters.bic) query.set('bic', filters.bic);
    if (filters.sortCode) query.set('sort_code', filters.sortCode);
    const body = await this.get(`/counterparties?${query.toString()}`);
    return collection(body, 'counterparties').map(item => this.parseCounterparty(item)).filter(item => item.id);
  }

  async listCounterpartyCountries(): Promise<RevolutCounterpartyCountry[]> {
    const body = await this.get('/counterparties/countries');
    return collection(body, 'countries').map(item => {
      const row = asRecord(item);
      return {
        country: stringValue(row.country) ?? '',
        currencies: collection(row.currencies).filter((value): value is string => typeof value === 'string'),
      };
    }).filter(item => item.country);
  }

  async listCounterpartyFields(
    country: string,
    currency: string,
    recipientType: RevolutRecipientType,
    route?: string,
  ): Promise<RevolutCounterpartyField[]> {
    const query = new URLSearchParams({
      country,
      currency,
      recipient_type: recipientType,
    });
    if (route) query.set('route', route);
    const body = await this.get(`/counterparties/fields?${query.toString()}`);
    return collection(body, 'fields').map(item => {
      const row = asRecord(item);
      const options = collection(row.options).map(option => {
        const entry = asRecord(option);
        return {
          value: stringValue(entry.value),
          name: stringValue(entry.name),
          label: stringValue(entry.label),
          default: entry.default === true,
        };
      });
      return {
        name: stringValue(row.name) ?? '',
        required: row.required === true,
        regex: stringValue(row.regex) ?? stringValue(asRecord(row.regex).pattern),
        options: options.length > 0 ? options : undefined,
      };
    }).filter(field => field.name);
  }

  async getCounterparty(id: string): Promise<RevolutCounterparty> {
    return this.parseCounterparty(await this.get(`/counterparty/${encodeURIComponent(id)}`));
  }

  async createCounterparty(request: CreateRevolutCounterpartyRequest): Promise<RevolutCounterparty> {
    return this.parseCounterparty(await this.post('/counterparty', request));
  }

  async listTransferReasons(): Promise<RevolutTransferReason[]> {
    const body = await this.get('/transfer-reasons');
    return collection(body, 'transfer_reasons', 'reasons').map(item => {
      const row = asRecord(item);
      return {
        country: stringValue(row.country),
        currency: stringValue(row.currency),
        code: stringValue(row.code) ?? '',
        description: stringValue(row.description) ?? '',
      };
    }).filter(reason => reason.code);
  }

  async listPaymentDrafts(): Promise<RevolutPaymentDraft[]> {
    const body = await this.get('/payment-drafts');
    return collection(body, 'payment_orders', 'payment_drafts', 'drafts')
      .map(item => this.parseDraft(item))
      .filter(item => item.id);
  }

  async getPaymentDraft(id: string): Promise<RevolutPaymentDraft> {
    const draft = this.parseDraft(await this.get(`/payment-drafts/${encodeURIComponent(id)}`));
    return { ...draft, id };
  }

  async createPaymentDraft(request: CreateRevolutPaymentDraftRequest): Promise<RevolutPaymentDraft> {
    return this.parseDraft(await this.post('/payment-drafts', request));
  }

  private parseCounterparty(value: unknown): RevolutCounterparty {
    const row = asRecord(value);
    return {
      id: stringValue(row.id) ?? '',
      name: stringValue(row.name),
      company_name: stringValue(row.company_name),
      profile_type: stringValue(row.profile_type),
      state: stringValue(row.state),
      accounts: collection(row.accounts).map(item => {
        const account = asRecord(item);
        return {
          ...account,
          id: stringValue(account.id) ?? '',
          currency: stringValue(account.currency) ?? '',
          state: stringValue(account.state),
          bank_country: stringValue(account.bank_country),
          iban: stringValue(account.iban),
          bic: stringValue(account.bic),
          account_no: stringValue(account.account_no),
          sort_code: stringValue(account.sort_code),
          routing_number: stringValue(account.routing_number),
          routing_code: stringValue(account.routing_code),
          route: stringValue(account.route),
        };
      }).filter(account => account.id),
    };
  }

  private parseDraft(value: unknown): RevolutPaymentDraft {
    const row = asRecord(value);
    return {
      id: stringValue(row.id) ?? '',
      title: stringValue(row.title),
      payments: collection(row.payments).map(item => {
        const payment = asRecord(item);
        const receiver = asRecord(payment.receiver);
        const amount = asRecord(payment.amount);
        const amountValue = typeof payment.amount === 'number' || typeof payment.amount === 'string'
          ? payment.amount
          : typeof amount.amount === 'number' || typeof amount.amount === 'string' ? amount.amount : undefined;
        return {
          account_id: stringValue(payment.account_id),
          receiver: {
            counterparty_id: stringValue(receiver.counterparty_id),
            account_id: stringValue(receiver.account_id),
          },
          amount: amountValue,
          currency: stringValue(payment.currency) ?? stringValue(amount.currency),
          reference: stringValue(payment.reference),
          transfer_reason_code: stringValue(payment.transfer_reason_code),
          state: stringValue(payment.state),
        };
      }),
    };
  }

  private async get(path: string): Promise<unknown> {
    try {
      return await this.request('GET', path, undefined);
    } catch (error) {
      if (error instanceof RevolutClientError && error.status === 401) {
        this.authenticator.invalidateAccessToken();
        await this.authenticator.getAccessToken(true);
        return this.request('GET', path, undefined);
      }
      throw error;
    }
  }

  private async post(path: '/counterparty' | '/payment-drafts', body: object): Promise<unknown> {
    try {
      return await this.request('POST', path, body);
    } catch (error) {
      if (error instanceof RevolutClientError && error.status === 401) {
        this.authenticator.invalidateAccessToken();
        await this.authenticator.getAccessToken(true);
        return this.request('POST', path, body);
      }
      throw error;
    }
  }

  private async request(method: 'GET' | 'POST', path: string, body: object | undefined): Promise<unknown> {
    const token = await this.authenticator.getAccessToken();
    await this.waitForRateSlot();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    let response: Response;
    try {
      response = await fetch(`${this.config.apiBaseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
    } catch {
      throw new RevolutClientError(
        'provider',
        'Revolut request failed before a verifiable response',
        undefined,
        method === 'GET',
        method === 'POST',
      );
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const details = revolutProviderErrorDetails(
        (await response.text()).slice(0, 20_000),
      );
      const kind = response.status === 401 || response.status === 403
        ? 'auth'
        : response.status === 429 ? 'rate_limit' : 'provider';
      const definitive = method === 'GET'
        || (response.status >= 400 && response.status < 500 && response.status !== 408);
      throw new RevolutClientError(
        kind,
        `Revolut request failed with HTTP ${response.status}`,
        response.status,
        definitive,
        method === 'POST' && !definitive,
        details,
      );
    }

    try {
      return await response.json();
    } catch {
      throw new RevolutClientError(
        'provider',
        'Revolut returned an invalid success response',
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

let sharedClient: RevolutClient | undefined;
let sharedClientConfigKey: string | undefined;

/** One process-wide client serializes token refresh and rate limiting. */
export function getRevolutClient(config: RevolutDraftConfig = loadRevolutDraftConfig()): RevolutClient {
  const key = JSON.stringify(config);
  if (!sharedClient || sharedClientConfigKey !== key) {
    sharedClient = new RevolutClient(config);
    sharedClientConfigKey = key;
  }
  return sharedClient;
}

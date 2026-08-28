import { createHash } from 'node:crypto';

import type { PaymentDraftDatabase } from '../database.js';
import type { PaymentDraftLogger } from '../shared/logger.js';
import {
  CreateWiseInvoicePaymentDraftInputSchema,
  type CreateWiseInvoicePaymentDraftResult,
} from '../shared/contracts.js';
import {
  reclaimPreWriteProviderReservation,
  releaseProviderReservation,
  reserveProviderResource,
  updateProviderReceipt,
  type ProviderResourceReceipt,
} from '../shared/resource-receipts.js';
import { fingerprint } from '../revolut/fingerprint.js';
import {
  canonicalDecimal,
  InvoicePaymentDataError,
  normalizeBusinessName,
  normalizeIdentifier,
  validateInvoice,
  type ValidatedInvoice,
} from '../shared/invoice-payment-data.js';
import {
  WiseClient,
  WiseClientError,
  type WiseQuote,
  type WiseRecipient,
  type WiseRecord,
  type WiseTransfer,
} from './client.js';
import {
  loadWiseDraftConfig,
  validateWiseCredentialFiles,
  type WiseDraftConfig,
} from './config.js';

type WiseDraftErrorCode =
  | "invalid_params"
  | "wise_profile_not_found"
  | "wise_source_balance_not_found"
  | "wise_source_balance_ambiguous"
  | "wise_corridor_not_allowed"
  | "wise_recipient_ambiguous"
  | "wise_recipient_details_required"
  | "wise_recipient_outcome_unknown"
  | "wise_quote_invalid"
  | "wise_quote_fee_exceeded"
  | "idempotency_conflict"
  | "draft_creation_in_progress"
  | "wise_draft_outcome_unknown"
  | "wise_auth_unavailable"
  | "rate_limited"
  | "wise_provider_error"
  | "wise_draft_verification_failed";

export class WiseDraftError extends Error {
  constructor(
    public readonly code: WiseDraftErrorCode,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'WiseDraftError';
  }
}

interface WorkflowContext {
  engine: PaymentDraftDatabase;
  clientId: string;
  logger: PaymentDraftLogger;
}

const CREATING_STALE_MS = 5 * 60 * 1000;

function providerError(error: unknown): WiseDraftError {
  if (error instanceof WiseDraftError) return error;
  if (error instanceof WiseClientError) {
    if (error.kind === 'auth') return new WiseDraftError('wise_auth_unavailable', 'Wise authentication is unavailable');
    if (error.kind === 'rate_limit') return new WiseDraftError('rate_limited', 'Wise rate limit was reached');
    return new WiseDraftError(
      'wise_provider_error',
      error.details?.message ?? 'Wise provider operation failed',
      {
        ...(error.status ? { providerStatus: error.status } : {}),
        ...(error.details?.invalidFields ? { invalidFields: error.details.invalidFields } : {}),
      },
    );
  }
  return new WiseDraftError('wise_provider_error', 'Wise provider operation failed');
}

async function providerRead<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw providerError(error);
  }
}

function validatedInvoice(raw: unknown): ValidatedInvoice {
  try {
    return validateInvoice(raw as Parameters<typeof validateInvoice>[0]);
  } catch (error) {
    if (error instanceof InvoicePaymentDataError) {
      throw new WiseDraftError('invalid_params', error.message, error.details);
    }
    throw error;
  }
}

function record(value: unknown): WiseRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as WiseRecord : {};
}

function text(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const normalized = String(value).trim();
  return normalized || undefined;
}

function leafStrings(value: unknown): string[] {
  if (typeof value === 'string' || typeof value === 'number') return [String(value)];
  if (Array.isArray(value)) return value.flatMap(leafStrings);
  if (value && typeof value === 'object') return Object.values(value).flatMap(leafStrings);
  return [];
}

function recipientMatches(recipient: WiseRecipient, invoice: ValidatedInvoice): boolean {
  if (normalizeBusinessName(recipient.name) !== normalizeBusinessName(invoice.recipientName)) return false;
  const identifiers = leafStrings(recipient.raw).map(normalizeIdentifier);
  const expected = [invoice.iban, invoice.accountNumber, invoice.routingCode].filter(
    (value): value is string => Boolean(value),
  );
  return recipient.active && expected.length > 0 && expected.every(value => identifiers.includes(value));
}

function deterministicUuid(...parts: string[]): string {
  const hash = createHash('sha256').update(parts.join('\u0000')).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function requirementFields(value: unknown): WiseRecord[] {
  if (Array.isArray(value)) return value.flatMap(requirementFields);
  const row = record(value);
  const own = text(row.key) || text(row.name) ? [row] : [];
  return [...own, ...Object.values(row).flatMap(requirementFields)];
}

function providerFieldValue(key: string, invoice: ValidatedInvoice): string | boolean | undefined {
  const normalized = key.replace(/^details\./, '').toLowerCase();
  if (normalized === 'accountholdername' || normalized === 'name') return invoice.recipientName;
  if (normalized === 'legaltype') return 'BUSINESS';
  if (normalized === 'currency') return invoice.currency;
  if (normalized === 'country') return invoice.country;
  if (normalized === 'iban') return invoice.iban;
  if (normalized === 'bic' || normalized === 'swift' || normalized === 'swiftcode') return invoice.bic;
  if (normalized === 'accountnumber') return invoice.accountNumber;
  if (['abartn', 'routingnumber', 'routingcode', 'sortcode'].includes(normalized)) return invoice.routingCode;
  if (normalized === 'accounttype') return invoice.recipientAccountType;
  if (normalized === 'email') return invoice.recipientEmail;
  if (normalized === 'address.firstline') return invoice.recipientAddressLine1;
  if (normalized === 'address.city') return invoice.recipientAddressCity;
  if (normalized === 'address.state') return invoice.recipientAddressState;
  if (normalized === 'address.postcode') return invoice.recipientAddressPostCode;
  if (normalized === 'address.country') return invoice.recipientAddressCountry;
  if (normalized === 'ownedbycustomer') return false;
  return undefined;
}

function allowedValues(field: WiseRecord): string[] {
  if (!Array.isArray(field.valuesAllowed)) return [];
  return field.valuesAllowed
    .map(value => text(record(value).key))
    .filter((value): value is string => Boolean(value));
}

function setRecipientField(body: WiseRecord, key: string, value: string | boolean): void {
  const path = key.replace(/^details\./, '');
  const rootFields: Record<string, string> = {
    accountholdername: 'accountHolderName',
    currency: 'currency',
    email: 'email',
    name: 'accountHolderName',
    ownedbycustomer: 'ownedByCustomer',
    profile: 'profile',
    type: 'type',
  };
  const rootField = rootFields[path.toLowerCase()];
  if (rootField) {
    body[rootField] = value;
    return;
  }
  const parts = path.split('.');
  let target = body.details as WiseRecord;
  for (const part of parts.slice(0, -1)) {
    const nested = record(target[part]);
    target[part] = nested;
    target = nested;
  }
  target[parts.at(-1)!] = value;
}

interface RecipientCandidate {
  type: string;
  body: WiseRecord;
  missing: string[];
  invalid: string[];
  availableOptions: Record<string, string[]>;
}

function preferredRecipientCandidate(
  candidates: RecipientCandidate[],
  invoice: ValidatedInvoice,
): RecipientCandidate | undefined {
  if (invoice.country === 'US' && invoice.routingCode) {
    const aba = candidates.find(candidate => candidate.type === 'aba');
    if (aba) return aba;
  }
  if (invoice.iban) {
    const iban = candidates.filter(candidate => candidate.type.toLowerCase().includes('iban'));
    if (iban.length === 1) return iban[0];
  }
  if (invoice.bic) {
    const swift = candidates.filter(candidate => candidate.type.toLowerCase().includes('swift'));
    if (swift.length === 1) return swift[0];
  }
  const minimumMissing = Math.min(...candidates.map(
    candidate => candidate.missing.length + candidate.invalid.length,
  ));
  const closest = candidates.filter(
    candidate => candidate.missing.length + candidate.invalid.length === minimumMissing,
  );
  return closest.length === 1 ? closest[0] : undefined;
}

export function buildRecipientRequest(
  requirements: WiseRecord[],
  profileId: string,
  invoice: ValidatedInvoice,
): WiseRecord {
  const candidates: RecipientCandidate[] = [];
  for (const group of requirements) {
    const type = text(group.type);
    if (!type) continue;
    const fields = requirementFields(group.fields);
    const body: WiseRecord = {
      currency: invoice.currency,
      type,
      profile: /^\d+$/.test(profileId) ? Number(profileId) : profileId,
      ownedByCustomer: false,
      accountHolderName: invoice.recipientName,
      details: { legalType: 'BUSINESS' },
    };
    const missing: string[] = [];
    const invalid: string[] = [];
    const availableOptions: Record<string, string[]> = {};
    for (const field of fields) {
      const key = text(field.key) ?? text(field.name);
      if (!key || field.required !== true) continue;
      let value = providerFieldValue(key, invoice);
      const options = allowedValues(field);
      if (value === undefined) {
        missing.push(key);
        if (options.length > 0 && options.length <= 20) availableOptions[key] = options;
        continue;
      }
      if (typeof value === 'string' && options.length > 0) {
        const normalizedValue = value.toLowerCase();
        const canonical = options.find(option => option.toLowerCase() === normalizedValue);
        if (!canonical) {
          invalid.push(key);
          if (options.length <= 20) availableOptions[key] = options;
          continue;
        }
        value = canonical;
      }
      setRecipientField(body, key, value);
    }
    if (invoice.recipientAddressState) {
      setRecipientField(body, 'address.state', invoice.recipientAddressState);
    }
    candidates.push({
      type,
      body,
      missing: [...new Set(missing)],
      invalid: [...new Set(invalid)],
      availableOptions,
    });
  }
  const selected = preferredRecipientCandidate(candidates, invoice);
  if (!selected) {
    throw new WiseDraftError(
      'wise_recipient_ambiguous',
      'Current Wise recipient requirements do not identify one safe recipient type',
    );
  }
  if (selected.missing.length > 0 || selected.invalid.length > 0) {
    throw new WiseDraftError(
      'wise_recipient_details_required',
      'Current Wise recipient requirements need more validated invoice data',
      {
        missingFields: selected.missing.slice(0, 10),
        invalidFields: selected.invalid.slice(0, 10),
        availableOptions: selected.availableOptions,
      },
    );
  }
  return selected.body;
}

async function createQuote(
  client: WiseClient,
  config: WiseDraftConfig,
  invoice: ValidatedInvoice,
  recipientId?: string,
): Promise<WiseQuote> {
  let quote: WiseQuote;
  try {
    quote = await client.createQuote(config.profileId, {
      sourceCurrency: invoice.currency,
      targetCurrency: invoice.currency,
      targetAmount: invoice.amountNumber,
      ...(recipientId ? { targetAccount: Number(recipientId) || recipientId } : {}),
    });
  } catch (error) {
    throw providerError(error);
  }
  const amount = canonicalDecimal(String(quote.targetAmount ?? ''));
  const expectedAmount = canonicalDecimal(invoice.amountText);
  if (
    !quote.id
    || quote.sourceCurrency !== invoice.currency
    || quote.targetCurrency !== invoice.currency
    || amount !== expectedAmount
    || (recipientId && quote.targetAccount && quote.targetAccount !== recipientId)
  ) {
    throw new WiseDraftError('wise_quote_invalid', 'Wise quote does not match the approved invoice');
  }
  const fee = Number(quote.fee ?? 0);
  if (!Number.isFinite(fee) || fee < 0 || fee > invoice.amountNumber * config.maxFeePercent / 100) {
    throw new WiseDraftError('wise_quote_fee_exceeded', 'Wise quote fee exceeds the configured tolerance');
  }
  return quote;
}

async function resolveRecipient(
  client: WiseClient,
  config: WiseDraftConfig,
  invoice: ValidatedInvoice,
  existing: WiseRecipient | undefined,
): Promise<WiseRecipient> {
  if (existing) return await providerRead(() => client.getRecipient(existing.id));
  const discoveryQuote = await createQuote(client, config, invoice);
  const requirements = await providerRead(() => client.getRecipientRequirements(discoveryQuote.id));
  const request = buildRecipientRequest(requirements, config.profileId, invoice);
  let created: WiseRecipient;
  try {
    created = await client.createRecipient(request);
  } catch (error) {
    if (error instanceof WiseClientError && error.outcomeUnknown) {
      throw new WiseDraftError('wise_recipient_outcome_unknown', 'Wise recipient creation requires operator reconciliation');
    }
    if (
      error instanceof WiseClientError
      && error.definitive
      && (error.status === 400 || error.status === 422)
    ) {
      throw new WiseDraftError(
        'wise_recipient_details_required',
        error.details?.message ?? 'Wise rejected the recipient details',
        error.details?.invalidFields ? { invalidFields: error.details.invalidFields } : undefined,
      );
    }
    throw providerError(error);
  }
  if (!created.id) {
    throw new WiseDraftError('wise_recipient_outcome_unknown', 'Wise returned no verifiable recipient ID');
  }
  const readBack = await providerRead(() => client.getRecipient(created.id));
  if (!recipientMatches(readBack, invoice)) {
    throw new WiseDraftError('wise_draft_verification_failed', 'Created Wise recipient does not match the validated invoice');
  }
  return readBack;
}

function quoteExpired(quote: WiseQuote): boolean {
  if (!quote.expiresAt) return false;
  const expiresAt = Date.parse(quote.expiresAt);
  return !Number.isFinite(expiresAt) || expiresAt <= Date.now() + 5_000;
}

function transferMatches(
  transfer: WiseTransfer,
  input: {
    profileId: string;
    recipientId: string;
    quoteId: string;
    currency: string;
    amount: string;
    reference: string;
    customerTransactionId: string;
  },
): boolean {
  const targetValue = canonicalDecimal(transfer.targetValue);
  return (!transfer.profileId || transfer.profileId === input.profileId)
    && transfer.targetAccount === input.recipientId
    && transfer.quoteId === input.quoteId
    && transfer.sourceCurrency === input.currency
    && targetValue === canonicalDecimal(input.amount)
    && transfer.targetCurrency === input.currency
    && transfer.reference === input.reference
    && transfer.customerTransactionId === input.customerTransactionId
    // Wise assigns a pay-in session before funding; the transfer status is the funding boundary.
    && transfer.status === 'incoming_payment_waiting';
}

async function reconcile(
  context: WorkflowContext,
  client: WiseClient,
  receipt: ProviderResourceReceipt,
  expected: Parameters<typeof transferMatches>[1],
): Promise<string> {
  const matches = (await providerRead(() => client.listTransfers(expected.profileId)))
    .filter(transfer => transfer.customerTransactionId === expected.customerTransactionId);
  if (matches.length !== 1) {
    await updateProviderReceipt(context.engine, receipt, 'outcome_unknown');
    throw new WiseDraftError('wise_draft_outcome_unknown', 'Wise transfer requires operator reconciliation');
  }
  const readBack = await providerRead(() => client.getTransfer(matches[0]!.id));
  if (!transferMatches(readBack, expected)) {
    await updateProviderReceipt(context.engine, receipt, 'outcome_unknown', readBack.id);
    throw new WiseDraftError('wise_draft_verification_failed', 'Wise transfer read-back did not match the canonical request');
  }
  await updateProviderReceipt(context.engine, receipt, 'created', readBack.id, expected.quoteId);
  return readBack.id;
}

export async function createWiseInvoicePaymentDraft(
  rawInput: unknown,
  context: WorkflowContext,
): Promise<CreateWiseInvoicePaymentDraftResult> {
  const parsed = CreateWiseInvoicePaymentDraftInputSchema.safeParse(rawInput);
  if (!parsed.success) throw new WiseDraftError('invalid_params', 'Invalid Wise payment-draft input');
  const invoice = validatedInvoice(parsed.data.invoice);
  let config: WiseDraftConfig;
  try {
    config = loadWiseDraftConfig();
    await validateWiseCredentialFiles(config);
  } catch (error) {
    throw providerError(error);
  }
  if (!config.corridors.has(`${invoice.currency}:${invoice.currency}`)) {
    throw new WiseDraftError('wise_corridor_not_allowed', 'The invoice currency corridor is not enabled for Wise');
  }
  const configuredBalances = config.sourceBalances.get(invoice.currency) ?? [];
  if (configuredBalances.length === 0) {
    throw new WiseDraftError('wise_source_balance_not_found', 'No permitted Wise source balance matches the invoice currency');
  }
  if (configuredBalances.length > 1) {
    throw new WiseDraftError('wise_source_balance_ambiguous', 'More than one permitted Wise source balance matches the invoice currency');
  }
  const client = new WiseClient(config);
  const profiles = await providerRead(() => client.listProfiles());
  if (!profiles.some(profile => text(profile.id) === config.profileId)) {
    throw new WiseDraftError('wise_profile_not_found', 'Configured Wise profile is unavailable');
  }
  const balances = await providerRead(() => client.listBalances(config.profileId));
  const balance = balances.find(candidate => text(candidate.id) === configuredBalances[0]
    && text(candidate.currency)?.toUpperCase() === invoice.currency);
  if (!balance) throw new WiseDraftError('wise_source_balance_not_found', 'Configured Wise source balance is unavailable');
  const recipients = await providerRead(() => client.listRecipients(config.profileId, invoice.currency));
  const exactRecipients = recipients.filter(recipient => recipientMatches(recipient, invoice));
  if (exactRecipients.length > 1) {
    throw new WiseDraftError('wise_recipient_ambiguous', 'More than one Wise recipient matches the invoice');
  }
  const customerTransactionId = deterministicUuid('wise', config.credentialOwner, parsed.data.inputRevisionId);
  const inputFingerprint = fingerprint(
    invoice.normalizedRecipientName,
    invoice.amountText,
    invoice.currency,
    invoice.reference,
    invoice.iban ?? '',
    invoice.accountNumber ?? '',
    invoice.routingCode ?? '',
  );
  const requestFingerprint = fingerprint(
    config.profileId,
    configuredBalances[0]!,
    invoice.amountText,
    invoice.currency,
    invoice.reference,
    invoice.normalizedRecipientName,
    invoice.iban ?? '',
    invoice.accountNumber ?? '',
    invoice.routingCode ?? '',
    customerTransactionId,
  );
  let reservation = await reserveProviderResource(context.engine, {
    provider: 'wise',
    credentialOwner: config.credentialOwner,
    revision: parsed.data.inputRevisionId,
    inputFingerprint,
    requestFingerprint,
    idempotencyKey: customerTransactionId,
  });
  if (
    reservation.row.input_fingerprint !== inputFingerprint
    || reservation.row.request_fingerprint !== requestFingerprint
    || reservation.row.idempotency_key !== customerTransactionId
  ) {
    throw new WiseDraftError('idempotency_conflict', 'Wise reservation conflicts with the approved invoice revision');
  }

  let storedQuoteId = reservation.row.quote_id;
  const existingRecipient = exactRecipients[0];
  if (
    !reservation.owned
    && reservation.row.status === 'outcome_unknown'
    && !reservation.row.resource_id
    && !storedQuoteId
    && existingRecipient
  ) {
    const reclaimed = await reclaimPreWriteProviderReservation(context.engine, reservation.row);
    if (!reclaimed) {
      throw new WiseDraftError(
        'draft_creation_in_progress',
        'Wise recipient recovery is already being continued',
      );
    }
    reservation = { owned: true, row: reclaimed };
    storedQuoteId = reclaimed.quote_id;
  }
  if (reservation.row.status === 'created' && reservation.row.resource_id && storedQuoteId && existingRecipient) {
    const readBack = await providerRead(() => client.getTransfer(reservation.row.resource_id!));
    const expected = {
      profileId: config.profileId,
      recipientId: existingRecipient.id,
      quoteId: storedQuoteId,
      currency: invoice.currency,
      amount: invoice.amountText,
      reference: invoice.reference,
      customerTransactionId,
    };
    if (!transferMatches(readBack, expected)) {
      throw new WiseDraftError('wise_draft_verification_failed', 'Stored Wise transfer no longer matches its receipt');
    }
    return {
      schemaVersion: '1', inputRevisionId: parsed.data.inputRevisionId, status: 'draft_created',
      provider: 'wise', draftId: readBack.id, idempotentReplay: true,
    };
  }
  if (!reservation.owned) {
    if (reservation.row.status === 'creating'
      && Date.now() - new Date(reservation.row.updated_at).getTime() < CREATING_STALE_MS) {
      throw new WiseDraftError('draft_creation_in_progress', 'Wise transfer creation is already in progress');
    }
    if (!storedQuoteId || !existingRecipient) {
      throw new WiseDraftError('wise_draft_outcome_unknown', 'Wise transfer requires operator reconciliation');
    }
    const draftId = await reconcile(context, client, reservation.row, {
      profileId: config.profileId,
      recipientId: existingRecipient.id,
      quoteId: storedQuoteId,
      currency: invoice.currency,
      amount: invoice.amountText,
      reference: invoice.reference,
      customerTransactionId,
    });
    return {
      schemaVersion: '1', inputRevisionId: parsed.data.inputRevisionId, status: 'draft_created',
      provider: 'wise', draftId, idempotentReplay: true,
    };
  }

  let recipient: WiseRecipient;
  try {
    recipient = await resolveRecipient(client, config, invoice, existingRecipient);
  } catch (error) {
    if (error instanceof WiseDraftError && error.code === 'wise_recipient_outcome_unknown') {
      await updateProviderReceipt(context.engine, reservation.row, 'outcome_unknown');
    } else {
      await releaseProviderReservation(context.engine, reservation.row);
    }
    throw error;
  }
  let quote: WiseQuote;
  try {
    quote = await createQuote(client, config, invoice, recipient.id);
    if (quoteExpired(quote)) quote = await createQuote(client, config, invoice, recipient.id);
  } catch (error) {
    await releaseProviderReservation(context.engine, reservation.row);
    throw error;
  }
  await updateProviderReceipt(context.engine, reservation.row, 'creating', undefined, quote.id);
  const expected = {
    profileId: config.profileId,
    recipientId: recipient.id,
    quoteId: quote.id,
    currency: invoice.currency,
    amount: invoice.amountText,
    reference: invoice.reference,
    customerTransactionId,
  };
  let created: WiseTransfer;
  try {
    created = await client.createTransfer({
      targetAccount: Number(recipient.id) || recipient.id,
      quoteUuid: quote.id,
      customerTransactionId,
      details: { reference: invoice.reference },
    });
  } catch (error) {
    if (error instanceof WiseClientError && error.definitive && !error.outcomeUnknown) {
      await releaseProviderReservation(context.engine, reservation.row);
      if (error.status === 400 || error.status === 422) {
        throw new WiseDraftError(
          'invalid_params',
          error.details?.message ?? 'Wise rejected the payment draft data',
          error.details?.invalidFields ? { invalidFields: error.details.invalidFields } : undefined,
        );
      }
      throw providerError(error);
    }
    await updateProviderReceipt(context.engine, reservation.row, 'outcome_unknown', undefined, quote.id);
    throw new WiseDraftError('wise_draft_outcome_unknown', 'Wise transfer outcome requires operator reconciliation');
  }
  if (!created.id) {
    await updateProviderReceipt(context.engine, reservation.row, 'outcome_unknown', undefined, quote.id);
    throw new WiseDraftError('wise_draft_outcome_unknown', 'Wise returned no verifiable transfer ID');
  }
  let readBack: WiseTransfer;
  try {
    readBack = await client.getTransfer(created.id);
  } catch {
    await updateProviderReceipt(context.engine, reservation.row, 'outcome_unknown', created.id, quote.id);
    throw new WiseDraftError('wise_draft_verification_failed', 'Wise transfer could not be verified');
  }
  if (!transferMatches(readBack, expected)) {
    await updateProviderReceipt(context.engine, reservation.row, 'outcome_unknown', created.id, quote.id);
    throw new WiseDraftError('wise_draft_verification_failed', 'Wise transfer read-back did not match the canonical request or was already funded');
  }
  await updateProviderReceipt(context.engine, reservation.row, 'created', readBack.id, quote.id);
  context.logger.info(`wise_draft client=${fingerprint(context.clientId).slice(0, 12)} revision=${fingerprint(parsed.data.inputRevisionId).slice(0, 12)} category=draft_created replay=false`);
  return {
    schemaVersion: '1', inputRevisionId: parsed.data.inputRevisionId, status: 'draft_created',
    provider: 'wise', draftId: readBack.id, idempotentReplay: false,
  };
}

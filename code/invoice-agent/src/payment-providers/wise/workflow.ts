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
  bicMatches,
  canonicalBic,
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
import type {
  PaymentRecipientType,
  ProviderFieldValues,
} from '../../payment-draft-domain.js';
import { WiseDraftError } from './errors.js';
import {
  prepareRecipientRequest,
  prepareTransferDetails,
  requireCompleteRecipient,
  requireCompleteTransferDetails,
} from './requirements.js';

export { WiseDraftError } from './errors.js';
export {
  buildRecipientRequest,
  buildTransferDetails,
} from './requirements.js';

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

async function requirementsRead<T>(
  fn: () => Promise<T>,
  code: 'wise_recipient_details_required' | 'wise_transfer_details_required',
): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (
      error instanceof WiseClientError
      && error.definitive
      && (error.status === 400 || error.status === 422)
    ) {
      throw new WiseDraftError(
        code,
        error.details?.message ?? 'Wise rejected the supplied requirement fields',
        error.details?.invalidFields
          ? { invalidFields: error.details.invalidFields }
          : undefined,
      );
    }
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

function nestedText(value: unknown, path: readonly string[]): string | undefined {
  let current = value;
  for (const part of path) current = record(current)[part];
  return text(current);
}

function wiseIdentifier(
  recipient: WiseRecipient,
  ...paths: ReadonlyArray<readonly string[]>
): string | undefined {
  for (const path of paths) {
    const value = nestedText(recipient.raw, path);
    if (value) return normalizeIdentifier(value);
  }
  return undefined;
}

export function recipientMatches(
  recipient: WiseRecipient,
  invoice: ValidatedInvoice,
  paymentRail: string | null | undefined,
  recipientType?: PaymentRecipientType,
): boolean {
  if (normalizeBusinessName(recipient.name) !== normalizeBusinessName(invoice.recipientName)) return false;
  const providerRail = text(recipient.raw.type);
  if (paymentRail && providerRail?.toLowerCase() !== paymentRail.toLowerCase()) return false;
  const legalType = wiseIdentifier(recipient, ['details', 'legalType'], ['legalType']);
  const expectedLegalType = recipientType === 'business' ? 'BUSINESS' : 'PRIVATE';
  if (recipientType && legalType && legalType !== expectedLegalType) return false;
  const checks = [
    invoice.iban
      ? wiseIdentifier(recipient, ['details', 'iban'], ['iban']) === invoice.iban
      : undefined,
    invoice.bic
      ? bicMatches(wiseIdentifier(
          recipient,
          ['details', 'bic'],
          ['details', 'swift'],
          ['details', 'swiftCode'],
          ['bic'],
          ['swiftCode'],
        ) ?? '', invoice.bic)
      : undefined,
    invoice.accountNumber
      ? wiseIdentifier(recipient, ['details', 'accountNumber'], ['accountNumber'])
        === invoice.accountNumber
      : undefined,
    invoice.routingCode
      ? wiseIdentifier(
          recipient,
          ['details', 'abartn'],
          ['details', 'routingNumber'],
          ['details', 'routingCode'],
          ['details', 'sortCode'],
        ) === invoice.routingCode
      : undefined,
  ].filter((matches): matches is boolean => matches !== undefined);
  return recipient.active && checks.length > 0 && checks.every(Boolean);
}

function deterministicUuid(...parts: string[]): string {
  const hash = createHash('sha256').update(parts.join('\u0000')).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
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
      preferredPayIn: 'BALANCE',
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
  recipientType: PaymentRecipientType,
  providerFields: ProviderFieldValues,
  paymentRail: string | null | undefined,
  existing: WiseRecipient | undefined,
): Promise<{ recipient: WiseRecipient; recognizedProviderFields: Set<string> }> {
  if (existing) {
    return {
      recipient: await providerRead(() => client.getRecipient(existing.id)),
      recognizedProviderFields: new Set(),
    };
  }
  const discoveryQuote = await createQuote(client, config, invoice);
  let requirements = await providerRead(
    () => client.getRecipientRequirements(discoveryQuote.id),
  );
  let prepared = prepareRecipientRequest(
    requirements,
    config.profileId,
    invoice,
    recipientType,
    providerFields,
    paymentRail,
  );
  const recognizedProviderFields = new Set(prepared.recognizedProviderFields);
  const refreshedValues = new Set<string>();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const newRefreshValues = prepared.refreshValues.filter(
      value => !refreshedValues.has(value),
    );
    if (newRefreshValues.length === 0) break;
    newRefreshValues.forEach(value => refreshedValues.add(value));
    requirements = await requirementsRead(() => client.refreshRecipientRequirements(
      discoveryQuote.id,
      prepared.body,
    ), 'wise_recipient_details_required');
    prepared = prepareRecipientRequest(
      requirements,
      config.profileId,
      invoice,
      recipientType,
      providerFields,
      prepared.type,
    );
    prepared.recognizedProviderFields.forEach(
      field => recognizedProviderFields.add(field),
    );
  }
  const request = requireCompleteRecipient(prepared);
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
  if (!recipientMatches(readBack, invoice, prepared.type, recipientType)) {
    throw new WiseDraftError('wise_draft_verification_failed', 'Created Wise recipient does not match the validated invoice');
  }
  return {
    recipient: readBack,
    recognizedProviderFields,
  };
}

async function resolveTransferDetails(
  client: WiseClient,
  recipientId: string,
  quoteId: string,
  customerTransactionId: string,
  reference: string,
  providerFields: ProviderFieldValues,
): Promise<{ details: WiseRecord; recognizedProviderFields: Set<string> }> {
  const targetAccount = Number(recipientId) || recipientId;
  let requirements = await requirementsRead(() => client.getTransferRequirements({
    targetAccount,
    quoteUuid: quoteId,
    customerTransactionId,
    details: { reference },
  }), 'wise_transfer_details_required');
  let prepared = prepareTransferDetails(requirements, reference, providerFields);
  const recognizedProviderFields = new Set(prepared.recognizedProviderFields);
  const refreshedValues = new Set<string>();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const newRefreshValues = prepared.refreshValues.filter(
      value => !refreshedValues.has(value),
    );
    if (newRefreshValues.length === 0) break;
    newRefreshValues.forEach(value => refreshedValues.add(value));
    requirements = await requirementsRead(() => client.getTransferRequirements({
      targetAccount,
      quoteUuid: quoteId,
      customerTransactionId,
      details: prepared.details,
    }), 'wise_transfer_details_required');
    prepared = prepareTransferDetails(requirements, reference, providerFields);
    prepared.recognizedProviderFields.forEach(
      field => recognizedProviderFields.add(field),
    );
  }
  return {
    details: requireCompleteTransferDetails(prepared),
    recognizedProviderFields,
  };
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
  const exactRecipients = recipients.filter(recipient => recipientMatches(
    recipient,
    invoice,
    parsed.data.paymentRail,
    parsed.data.recipientType,
  ));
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
    invoice.bic ? canonicalBic(invoice.bic) : '',
    invoice.accountNumber ?? '',
    invoice.routingCode ?? '',
    parsed.data.recipientType,
    parsed.data.paymentRail ?? '',
    JSON.stringify(Object.entries(parsed.data.providerFields).sort(([left], [right]) =>
      left.localeCompare(right))),
  );
  const requestFingerprint = fingerprint(
    config.profileId,
    configuredBalances[0]!,
    invoice.amountText,
    invoice.currency,
    invoice.reference,
    invoice.normalizedRecipientName,
    invoice.iban ?? '',
    invoice.bic ? canonicalBic(invoice.bic) : '',
    invoice.accountNumber ?? '',
    invoice.routingCode ?? '',
    parsed.data.recipientType,
    parsed.data.paymentRail ?? '',
    JSON.stringify(Object.entries(parsed.data.providerFields).sort(([left], [right]) =>
      left.localeCompare(right))),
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

  let storedQuoteId = reservation.row.context_resource_id;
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
    storedQuoteId = reclaimed.context_resource_id;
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
  let recognizedRecipientFields: Set<string>;
  try {
    const resolved = await resolveRecipient(
      client,
      config,
      invoice,
      parsed.data.recipientType,
      parsed.data.providerFields,
      parsed.data.paymentRail,
      existingRecipient,
    );
    recipient = resolved.recipient;
    recognizedRecipientFields = resolved.recognizedProviderFields;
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
  let transferDetails: {
    details: WiseRecord;
    recognizedProviderFields: Set<string>;
  };
  try {
    transferDetails = await resolveTransferDetails(
      client,
      recipient.id,
      quote.id,
      customerTransactionId,
      invoice.reference,
      parsed.data.providerFields,
    );
  } catch (error) {
    await releaseProviderReservation(context.engine, reservation.row);
    throw error;
  }
  const recognizedProviderFields = new Set([
    ...recognizedRecipientFields,
    ...transferDetails.recognizedProviderFields,
  ]);
  const unknownProviderFields = Object.keys(parsed.data.providerFields).filter(
    field => !recognizedProviderFields.has(field),
  );
  if (unknownProviderFields.length > 0) {
    await releaseProviderReservation(context.engine, reservation.row);
    throw new WiseDraftError(
      'wise_transfer_details_required',
      'Some supplied Wise fields are not applicable to the current requirements',
      { invalidFields: unknownProviderFields.sort() },
    );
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
      details: transferDetails.details,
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

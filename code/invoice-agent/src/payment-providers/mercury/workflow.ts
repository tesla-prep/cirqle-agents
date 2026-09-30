import type { PaymentDraftDatabase } from '../database.js';
import type { PaymentDraftLogger } from '../shared/logger.js';
import {
  CreateMercuryInvoicePaymentDraftInputSchema,
  type CreateMercuryInvoicePaymentDraftResult,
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
  MercuryClient,
  MercuryClientError,
  type CreateMercuryApprovalRequest,
  type CreateMercuryRecipientRequest,
  type MercuryApprovalRequest,
  type MercuryRecord,
  type MercuryRecipient,
} from './client.js';
import { loadMercuryDraftConfig } from './config.js';
import type { PaymentRecipientType } from '../../payment-draft-domain.js';

type MercuryDraftErrorCode =
  | "invalid_params"
  | "saved_recipient_not_found"
  | "mercury_source_account_not_found"
  | "mercury_source_account_ambiguous"
  | "mercury_recipient_not_found"
  | "mercury_recipient_ambiguous"
  | "mercury_recipient_details_required"
  | "idempotency_conflict"
  | "draft_creation_in_progress"
  | "mercury_draft_outcome_unknown"
  | "mercury_auth_unavailable"
  | "rate_limited"
  | "mercury_provider_error"
  | "mercury_draft_verification_failed";

export class MercuryDraftError extends Error {
  constructor(
    public readonly code: MercuryDraftErrorCode,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'MercuryDraftError';
  }
}

interface WorkflowContext {
  engine: PaymentDraftDatabase;
  clientId: string;
  logger: PaymentDraftLogger;
}

const CREATING_STALE_MS = 5 * 60 * 1000;

function providerError(error: unknown): MercuryDraftError {
  if (error instanceof MercuryDraftError) return error;
  if (error instanceof MercuryClientError) {
    if (error.kind === 'auth') {
      return new MercuryDraftError('mercury_auth_unavailable', 'Mercury authentication is unavailable');
    }
    if (error.kind === 'rate_limit') return new MercuryDraftError('rate_limited', 'Mercury rate limit was reached');
    return new MercuryDraftError(
      'mercury_provider_error',
      error.details?.message ?? 'Mercury provider operation failed',
      {
        ...(error.status ? { providerStatus: error.status } : {}),
        ...(error.details?.invalidFields ? { invalidFields: error.details.invalidFields } : {}),
      },
    );
  }
  return new MercuryDraftError('mercury_provider_error', 'Mercury provider operation failed');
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
      throw new MercuryDraftError('invalid_params', error.message, error.details);
    }
    throw error;
  }
}

function record(value: unknown): MercuryRecord {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as MercuryRecord
    : {};
}

type MercuryPaymentRail = CreateMercuryApprovalRequest['paymentMethod'];

function recipientRoutingInfo(
  recipient: MercuryRecipient,
  paymentRail: MercuryPaymentRail,
): MercuryRecord {
  const field = paymentRail === 'ach'
    ? 'electronicRoutingInfo'
    : paymentRail === 'domesticWire'
      ? 'domesticWireRoutingInfo'
      : 'internationalWireRoutingInfo';
  return record(recipient.raw[field]);
}

export function recipientMatches(
  recipient: MercuryRecipient,
  invoice: ValidatedInvoice,
  paymentRail: MercuryPaymentRail,
  recipientType: PaymentRecipientType,
): boolean {
  if (normalizeBusinessName(recipient.name ?? '') !== normalizeBusinessName(invoice.recipientName)) return false;
  const routing = recipientRoutingInfo(recipient, paymentRail);
  const matches = (
    fieldNames: string[],
    expected: string | undefined,
    equivalent: (left: string, right: string) => boolean = (left, right) =>
      normalizeIdentifier(left) === normalizeIdentifier(right),
  ): boolean | undefined => {
    if (!expected) return undefined;
    const actual = fieldNames
      .map(field => routing[field])
      .find(value => typeof value === 'string' || typeof value === 'number');
    return actual !== undefined && equivalent(String(actual), expected);
  };
  const checks = paymentRail === 'internationalWire'
    ? [
        matches(['iban'], invoice.iban),
        matches(['bic', 'swiftCode'], invoice.bic, bicMatches),
        // Mercury returns a non-IBAN international account number in `iban`.
        matches(['accountNumber', 'iban'], invoice.accountNumber),
      ]
    : [
        matches(['accountNumber'], invoice.accountNumber),
        matches(['routingNumber'], invoice.routingCode),
        ...(paymentRail === 'ach'
          ? [matches(['electronicAccountType'], mercuryAccountType(invoice, recipientType))]
          : []),
      ];
  const applicableChecks = checks.filter(
    (matches): matches is boolean => matches !== undefined,
  );
  return applicableChecks.length > 0 && applicableChecks.every(Boolean);
}

export function activeRecipient(recipient: MercuryRecipient): boolean {
  return !recipient.status || ['active', 'verified'].includes(recipient.status.toLowerCase());
}

function extractRecipientEmail(invoice: ValidatedInvoice): string | null {
  if (invoice.recipientEmail) return invoice.recipientEmail;
  const source = invoice.invoice.supplierAddress ?? '';
  const matches = source.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) ?? [];
  const unique = [...new Set(matches.map(value => value.toLowerCase()))];
  return unique.length === 1 ? unique[0]! : null;
}

function mercuryAddress(invoice: ValidatedInvoice): MercuryRecord | null {
  if (
    !invoice.recipientAddressLine1
    || !invoice.recipientAddressCity
    || !invoice.recipientAddressState
    || !invoice.recipientAddressPostCode
    || !invoice.recipientAddressCountry
  ) return null;
  return {
    address1: invoice.recipientAddressLine1,
    city: invoice.recipientAddressCity,
    region: invoice.recipientAddressState,
    postalCode: invoice.recipientAddressPostCode,
    country: invoice.recipientAddressCountry,
  };
}

function mercuryAccountType(
  invoice: ValidatedInvoice,
  recipientType: PaymentRecipientType,
): string | undefined {
  if (!['CHECKING', 'SAVINGS'].includes(invoice.recipientAccountType ?? '')) return undefined;
  const ownership = recipientType === 'business' ? 'business' : 'personal';
  const account = invoice.recipientAccountType === 'CHECKING' ? 'Checking' : 'Savings';
  return `${ownership}${account}`;
}

function missingMercuryRecipientFields(
  invoice: ValidatedInvoice,
  email: string | null,
  paymentRail: MercuryPaymentRail,
): string[] {
  return [
    ...(!email ? ['paymentRecipientEmail'] : []),
    ...(!invoice.accountNumber ? ['accountNumber'] : []),
    ...(!invoice.routingCode || invoice.country !== 'US' ? ['routingCode'] : []),
    ...(paymentRail === 'ach'
      && !['CHECKING', 'SAVINGS'].includes(invoice.recipientAccountType ?? '')
      ? ['paymentRecipientAccountType'] : []),
    ...(!invoice.recipientAddressLine1 ? ['paymentRecipientAddressLine1'] : []),
    ...(!invoice.recipientAddressCity ? ['paymentRecipientAddressCity'] : []),
    ...(!invoice.recipientAddressState ? ['paymentRecipientAddressState'] : []),
    ...(!invoice.recipientAddressPostCode ? ['paymentRecipientAddressPostCode'] : []),
    ...(!invoice.recipientAddressCountry ? ['paymentRecipientAddressCountry'] : []),
  ];
}

export function buildMercuryRecipientRequest(
  invoice: ValidatedInvoice,
  recipientType: PaymentRecipientType,
  paymentRail: Exclude<MercuryPaymentRail, 'internationalWire'>,
): CreateMercuryRecipientRequest {
  const email = extractRecipientEmail(invoice);
  const address = mercuryAddress(invoice);
  const missingFields = missingMercuryRecipientFields(invoice, email, paymentRail);
  const accountType = mercuryAccountType(invoice, recipientType);
  if (missingFields.length > 0 || !email || !address) {
    throw new MercuryDraftError(
      'mercury_recipient_details_required',
      'Mercury requires complete recipient details, including the recipient legal address',
      { missingFields },
    );
  }
  const routingInfo = {
    ...(paymentRail === 'ach' ? { electronicAccountType: accountType } : {}),
    accountNumber: invoice.accountNumber,
    routingNumber: invoice.routingCode,
    address,
  };
  return {
    name: invoice.recipientName,
    emails: [email],
    ...(paymentRail === 'ach'
      ? { electronicRoutingInfo: routingInfo }
      : { domesticWireRoutingInfo: routingInfo }),
  };
}

export async function resolveRecipient(
  client: MercuryClient,
  invoice: ValidatedInvoice,
  recipientType: PaymentRecipientType,
  paymentRail: MercuryPaymentRail,
  existing?: MercuryRecipient,
): Promise<MercuryRecipient> {
  if (existing) return await providerRead(() => client.getRecipient(existing.id));

  if (paymentRail === 'internationalWire') {
    throw new MercuryDraftError(
      'mercury_recipient_not_found',
      'Mercury requires an international-wire recipient to be set up through a recipient invite or the Mercury dashboard before an approval draft can be created',
    );
  }

  const request = buildMercuryRecipientRequest(invoice, recipientType, paymentRail);
  let created: MercuryRecipient;
  try {
    created = await client.createRecipient(request);
  } catch (error) {
    if (error instanceof MercuryClientError && error.outcomeUnknown) {
      throw new MercuryDraftError(
        'mercury_draft_outcome_unknown',
        'Mercury recipient creation requires operator reconciliation',
      );
    }
    if (
      error instanceof MercuryClientError
      && error.definitive
      && (error.status === 400 || error.status === 422)
    ) {
      throw new MercuryDraftError(
        'mercury_recipient_details_required',
        error.details?.message ?? 'Mercury rejected the recipient details',
        error.details?.invalidFields ? { invalidFields: error.details.invalidFields } : undefined,
      );
    }
    throw providerError(error);
  }
  const readBack = await providerRead(() => client.getRecipient(created.id));
  if (!readBack.id || !recipientMatches(
    readBack,
    invoice,
    paymentRail,
    recipientType,
  )) {
    throw new MercuryDraftError(
      'mercury_draft_verification_failed',
      'Created Mercury recipient did not match the validated invoice',
    );
  }
  return readBack;
}

function approvalRequestMatches(
  actual: MercuryApprovalRequest,
  expected: CreateMercuryApprovalRequest,
  accountId: string,
): boolean {
  const actualAmount = canonicalDecimal(String(actual.amount ?? ''));
  const expectedAmount = canonicalDecimal(String(expected.amount));
  const expectedPurpose = expected.purpose?.simple;
  const responseIncludesPurpose = actual.purposeCategory !== undefined
    || actual.purposeAdditionalInfo !== undefined;
  return actual.accountId === accountId
    && actual.recipientId === expected.recipientId
    && actualAmount === expectedAmount
    && actual.externalMemo === expected.externalMemo
    && actual.paymentMethod === expected.paymentMethod
    && (!responseIncludesPurpose || (expectedPurpose !== undefined
      && actual.purposeCategory === expectedPurpose.category
      && actual.purposeAdditionalInfo === expectedPurpose.additionalInfo
    ))
    && (!actual.idempotencyKey || actual.idempotencyKey === expected.idempotencyKey)
    && actual.status?.toLowerCase() === 'pendingapproval';
}

export function buildMercuryApprovalRequest(
  invoice: ValidatedInvoice,
  recipientId: string,
  idempotencyKey: string,
  paymentRail: MercuryPaymentRail,
): CreateMercuryApprovalRequest {
  return {
    amount: invoice.amountNumber,
    externalMemo: invoice.reference,
    idempotencyKey,
    note: `Invoice ${invoice.reference}`,
    paymentMethod: paymentRail,
    ...(paymentRail === 'ach' ? {} : {
      purpose: { simple: { category: 'vendor', additionalInfo: invoice.recipientName } },
    }),
    recipientId,
  };
}

export function canReclaimMercuryRecipientCreation(
  receipt: ProviderResourceReceipt,
): boolean {
  return receipt.status === 'outcome_unknown'
    && !receipt.resource_id
    && !receipt.context_resource_id;
}

async function reconcile(
  context: WorkflowContext,
  client: MercuryClient,
  receipt: ProviderResourceReceipt,
  request: CreateMercuryApprovalRequest,
  accountId: string,
): Promise<string | null> {
  const candidates = (await providerRead(() => client.listApprovalRequests()))
    .filter(candidate => approvalRequestMatches(candidate, request, accountId));
  if (candidates.length === 0) return null;
  if (candidates.length > 1) {
    await updateProviderReceipt(context.engine, receipt, 'outcome_unknown');
    throw new MercuryDraftError(
      'mercury_draft_outcome_unknown',
      'Mercury approval request requires operator reconciliation',
    );
  }
  const readBack = await providerRead(() => client.getApprovalRequest(candidates[0]!.id));
  if (!approvalRequestMatches(readBack, request, accountId)) {
    await updateProviderReceipt(context.engine, receipt, 'outcome_unknown', readBack.id);
    throw new MercuryDraftError(
      'mercury_draft_verification_failed',
      'Mercury approval request read-back did not match the canonical request',
    );
  }
  await updateProviderReceipt(context.engine, receipt, 'created', readBack.id);
  return readBack.id;
}

export async function createMercuryInvoicePaymentDraft(
  rawInput: unknown,
  context: WorkflowContext,
): Promise<CreateMercuryInvoicePaymentDraftResult> {
  const parsed = CreateMercuryInvoicePaymentDraftInputSchema.safeParse(rawInput);
  if (!parsed.success) throw new MercuryDraftError('invalid_params', 'Invalid Mercury payment-draft input');
  const invoice = validatedInvoice(parsed.data.invoice);
  if (Object.keys(parsed.data.providerFields).length > 0) {
    throw new MercuryDraftError(
      'mercury_recipient_details_required',
      'Mercury did not request the supplied provider-specific fields',
      { invalidFields: Object.keys(parsed.data.providerFields).sort() },
    );
  }
  if (invoice.currency !== 'USD') {
    throw new MercuryDraftError(
      'invalid_params',
      'Mercury request-send-money only accepts USD amounts',
      { invalidFields: ['currency'] },
    );
  }
  let config;
  try {
    config = loadMercuryDraftConfig();
  } catch (error) {
    throw providerError(error);
  }
  const configuredAccounts = config.sourceAccounts.get(invoice.currency) ?? [];
  if (configuredAccounts.length === 0) {
    throw new MercuryDraftError('mercury_source_account_not_found', 'No permitted Mercury source account matches the invoice currency');
  }
  if (configuredAccounts.length > 1) {
    throw new MercuryDraftError('mercury_source_account_ambiguous', 'More than one permitted Mercury source account matches the invoice currency');
  }
  const client = new MercuryClient(config);
  const accounts = await providerRead(() => client.listAccounts());
  const account = accounts.find(candidate => candidate.id === configuredAccounts[0]);
  if (!account || (account.status && !['active', 'open'].includes(account.status.toLowerCase()))) {
    throw new MercuryDraftError('mercury_source_account_not_found', 'Configured Mercury source account is unavailable');
  }
  const recipients = (await providerRead(() => client.listRecipients())).filter(activeRecipient);
  const savedRecipient = parsed.data.savedRecipient;
  const exactRecipients = recipients.filter(recipient => recipientMatches(
    recipient,
    invoice,
    parsed.data.paymentRail,
    parsed.data.recipientType,
  ) && (!savedRecipient || recipient.id === savedRecipient.providerRecipientId));
  if (savedRecipient && exactRecipients.length === 0) {
    throw new MercuryDraftError('saved_recipient_not_found', 'The chosen saved Mercury recipient no longer matches the invoice payment details');
  }
  if (exactRecipients.length > 1) {
    throw new MercuryDraftError('mercury_recipient_ambiguous', 'More than one Mercury recipient matches the invoice');
  }
  const idempotencyKey = `ia-${fingerprint('mercury', config.credentialOwner, parsed.data.inputRevisionId).slice(0, 32)}`;
  const method = parsed.data.paymentRail;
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
    method,
    savedRecipient?.providerRecipientId ?? '',
  );
  const requestFingerprint = fingerprint(
    account.id,
    invoice.normalizedRecipientName,
    invoice.iban ?? '',
    invoice.bic ? canonicalBic(invoice.bic) : '',
    invoice.accountNumber ?? '',
    invoice.routingCode ?? '',
    invoice.amountText,
    invoice.currency,
    invoice.reference,
    method,
    idempotencyKey,
  );
  let reservation = await reserveProviderResource(context.engine, {
    provider: 'mercury',
    credentialOwner: config.credentialOwner,
    revision: parsed.data.inputRevisionId,
    inputFingerprint,
    requestFingerprint,
    idempotencyKey,
  });
  if (
    reservation.row.input_fingerprint !== inputFingerprint
    || reservation.row.request_fingerprint !== requestFingerprint
    || reservation.row.idempotency_key !== idempotencyKey
  ) {
    throw new MercuryDraftError('idempotency_conflict', 'Mercury reservation conflicts with the approved invoice revision');
  }
  if (!reservation.owned && !exactRecipients[0]) {
    throw new MercuryDraftError(
      'mercury_draft_outcome_unknown',
      'Mercury recipient or approval request requires operator reconciliation',
    );
  }
  let recipient: MercuryRecipient;
  try {
    recipient = await resolveRecipient(
      client,
      invoice,
      parsed.data.recipientType,
      method,
      exactRecipients[0],
    );
  } catch (error) {
    if (error instanceof MercuryDraftError && error.code === 'mercury_draft_outcome_unknown') {
      await updateProviderReceipt(context.engine, reservation.row, 'outcome_unknown');
    } else if (reservation.owned) {
      await releaseProviderReservation(context.engine, reservation.row);
    }
    throw error;
  }
  const request = buildMercuryApprovalRequest(
    invoice,
    recipient.id,
    idempotencyKey,
    method,
  );
  if (reservation.row.status === 'created' && reservation.row.resource_id) {
    const readBack = await providerRead(() => client.getApprovalRequest(reservation.row.resource_id!));
    if (!approvalRequestMatches(readBack, request, account.id)) {
      throw new MercuryDraftError('mercury_draft_verification_failed', 'Stored Mercury request no longer matches its receipt');
    }
    return {
      schemaVersion: '1',
      inputRevisionId: parsed.data.inputRevisionId,
      status: 'draft_created',
      provider: 'mercury',
      draftId: readBack.id,
      idempotentReplay: true,
    };
  }
  if (!reservation.owned) {
    if (reservation.row.status === 'creating'
      && Date.now() - new Date(reservation.row.updated_at).getTime() < CREATING_STALE_MS) {
      throw new MercuryDraftError('draft_creation_in_progress', 'Mercury approval request creation is already in progress');
    }
    const draftId = await reconcile(context, client, reservation.row, request, account.id);
    if (draftId) {
      return {
        schemaVersion: '1',
        inputRevisionId: parsed.data.inputRevisionId,
        status: 'draft_created',
        provider: 'mercury',
        draftId,
        idempotentReplay: true,
      };
    }
    if (canReclaimMercuryRecipientCreation(reservation.row)) {
      const reclaimed = await reclaimPreWriteProviderReservation(
        context.engine,
        reservation.row,
      );
      if (!reclaimed) {
        throw new MercuryDraftError(
          'draft_creation_in_progress',
          'Mercury recipient recovery is already being continued',
        );
      }
      reservation = { owned: true, row: reclaimed };
    } else {
      await updateProviderReceipt(context.engine, reservation.row, 'outcome_unknown');
      throw new MercuryDraftError(
        'mercury_draft_outcome_unknown',
        'Mercury approval request requires operator reconciliation',
      );
    }
  }

  await updateProviderReceipt(
    context.engine,
    reservation.row,
    'creating',
    undefined,
    recipient.id,
  );
  let created: MercuryApprovalRequest;
  try {
    created = await client.createApprovalRequest(account.id, request);
  } catch (error) {
    if (error instanceof MercuryClientError && error.definitive && !error.outcomeUnknown) {
      await releaseProviderReservation(context.engine, reservation.row);
      if (error.status === 400 || error.status === 422) {
        throw new MercuryDraftError(
          'invalid_params',
          error.details?.message ?? 'Mercury rejected the payment draft data',
          error.details?.invalidFields ? { invalidFields: error.details.invalidFields } : undefined,
        );
      }
      throw providerError(error);
    }
    await updateProviderReceipt(
      context.engine,
      reservation.row,
      'outcome_unknown',
      undefined,
      recipient.id,
    );
    throw new MercuryDraftError('mercury_draft_outcome_unknown', 'Mercury approval request outcome requires operator resolution');
  }
  if (!created.id) {
    await updateProviderReceipt(context.engine, reservation.row, 'outcome_unknown');
    throw new MercuryDraftError('mercury_draft_outcome_unknown', 'Mercury returned no verifiable approval request ID');
  }
  let readBack: MercuryApprovalRequest;
  try {
    readBack = await client.getApprovalRequest(created.id);
  } catch {
    await updateProviderReceipt(context.engine, reservation.row, 'outcome_unknown', created.id);
    throw new MercuryDraftError('mercury_draft_verification_failed', 'Mercury approval request could not be verified');
  }
  if (!approvalRequestMatches(readBack, request, account.id)) {
    await updateProviderReceipt(context.engine, reservation.row, 'outcome_unknown', created.id);
    throw new MercuryDraftError('mercury_draft_verification_failed', 'Mercury approval request read-back did not match the canonical request');
  }
  await updateProviderReceipt(context.engine, reservation.row, 'created', readBack.id);
  context.logger.info(`mercury_draft client=${fingerprint(context.clientId).slice(0, 12)} revision=${fingerprint(parsed.data.inputRevisionId).slice(0, 12)} category=draft_created replay=false`);
  return {
    schemaVersion: '1',
    inputRevisionId: parsed.data.inputRevisionId,
    status: 'draft_created',
    provider: 'mercury',
    draftId: readBack.id,
    idempotentReplay: false,
  };
}

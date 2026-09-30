import type { PaymentDraftDatabase } from '../database.js';
import {
  RevolutClient,
  RevolutClientError,
  type CreateRevolutCounterpartyRequest,
  type RevolutCounterparty,
  type RevolutCounterpartyField,
  type RevolutPaymentMethod,
} from './client.js';
import { RevolutDraftError, mapClientError, safeProviderRead } from './errors.js';
import { fingerprint } from './fingerprint.js';
import {
  bicMatches,
  canonicalBic,
  normalizeBusinessName,
  normalizeIdentifier,
  normalizeName,
  type ValidatedInvoice,
} from '../shared/invoice-payment-data.js';
import type { RevolutRecipientType } from './contracts.js';
import type { SavedRecipientSelection } from '../shared/contracts.js';
import type { ProviderFieldValues } from '../../payment-draft-domain.js';

const CREATING_STALE_MS = 5 * 60 * 1000;

export interface ResolvedCounterparty {
  counterpartyId: string;
  paymentMethodId: string;
  singlePaymentMethod?: boolean;
}

interface CounterpartyReceiptRow {
  recipient_fingerprint: string;
  status: 'creating' | 'created' | 'outcome_unknown';
  counterparty_id: string | null;
  updated_at: Date | string;
}

export function counterpartyUsable(state: string | undefined): boolean {
  return !state || state.toLowerCase() === 'created' || state.toLowerCase() === 'active';
}

function methodMatches(
  method: RevolutPaymentMethod,
  invoice: ValidatedInvoice,
  paymentRail: string | null | undefined,
): boolean {
  if (!counterpartyUsable(method.state) || method.currency.toUpperCase() !== invoice.currency) return false;
  if (paymentRail && method.route
    && method.route.toLowerCase() !== paymentRail.toLowerCase()) return false;
  const methodIban = method.iban ? normalizeIdentifier(method.iban) : undefined;
  if (invoice.iban) {
    if (methodIban !== invoice.iban) return false;
    if (invoice.bic && (!method.bic || !bicMatches(method.bic, invoice.bic))) return false;
    return true;
  }
  const account = method.account_no ? normalizeIdentifier(method.account_no) : undefined;
  if (!invoice.accountNumber || account !== invoice.accountNumber) return false;
  if (invoice.bic && (!method.bic || !bicMatches(method.bic, invoice.bic))) return false;
  const routing = method.routing_number ?? method.sort_code ?? method.routing_code;
  return !invoice.routingCode || (!!routing && normalizeIdentifier(routing) === invoice.routingCode);
}

function matchingMethods(
  counterparty: RevolutCounterparty,
  invoice: ValidatedInvoice,
  paymentRail: string | null | undefined,
): RevolutPaymentMethod[] {
  return (counterparty.accounts ?? []).filter(
    method => methodMatches(method, invoice, paymentRail),
  );
}

// Saved names differ from invoices in punctuation and legal suffixes ("Co., Ltd"
// versus "Co., Ltd."); the exact account identifiers still decide the match.
function sameRecipientName(name: string, invoice: ValidatedInvoice): boolean {
  return normalizeBusinessName(name) === normalizeBusinessName(invoice.recipientName);
}

function counterpartyLookupFilters(
  invoice: ValidatedInvoice,
  byName: boolean,
): Parameters<RevolutClient['listCounterparties']>[0] {
  const filters: Parameters<RevolutClient['listCounterparties']>[0] = byName
    ? { name: invoice.recipientName }
    : {};
  if (invoice.iban) {
    filters.iban = invoice.iban;
    if (invoice.bic) filters.bic = invoice.bic;
  } else if (invoice.country === 'GB') {
    if (invoice.accountNumber) filters.accountNo = invoice.accountNumber;
    if (invoice.routingCode) filters.sortCode = invoice.routingCode;
  }
  return filters;
}

export async function findExactCounterparties(
  client: RevolutClient,
  invoice: ValidatedInvoice,
  recipientType: RevolutRecipientType,
  paymentRail?: string | null,
): Promise<Array<{
  counterparty: RevolutCounterparty;
  methods: RevolutPaymentMethod[];
}>> {
  const exactMatches = (rows: RevolutCounterparty[]) => rows.flatMap(counterparty => {
    const name = counterparty.name ?? counterparty.company_name;
    if (!name || !sameRecipientName(name, invoice)
      || !counterpartyUsable(counterparty.state)
      || (counterparty.profile_type && counterparty.profile_type.toLowerCase() !== recipientType)) return [];
    const methods = matchingMethods(counterparty, invoice, paymentRail);
    return methods.length > 0 ? [{ counterparty, methods }] : [];
  });
  const matches = exactMatches(await client.listCounterparties(counterpartyLookupFilters(invoice, true)));
  if (matches.length > 0) return matches;
  // Revolut filters `name` by its saved spelling, so look again without it.
  return exactMatches(await client.listCounterparties(counterpartyLookupFilters(invoice, false)));
}

export function chooseExactCounterparty(
  exactMatches: Awaited<ReturnType<typeof findExactCounterparties>>,
  savedRecipient?: SavedRecipientSelection,
): ResolvedCounterparty | null {
  const matches = savedRecipient
    ? exactMatches.flatMap(match => match.counterparty.id !== savedRecipient.providerRecipientId ? [] : [{
        ...match,
        methods: match.methods.filter(method =>
          !savedRecipient.providerMethodId || method.id === savedRecipient.providerMethodId),
      }]).filter(match => match.methods.length > 0)
    : exactMatches;
  if (savedRecipient && matches.length === 0) {
    throw new RevolutDraftError('saved_recipient_not_found', 'The chosen saved Revolut recipient no longer matches the invoice payment details');
  }
  if (matches.length > 1) {
    throw new RevolutDraftError('revolut_counterparty_ambiguous', 'More than one exact Revolut counterparty matches the invoice');
  }
  if (matches.length === 0) return null;
  const match = matches[0]!;
  if (match.methods.length > 1) {
    throw new RevolutDraftError('revolut_payment_method_ambiguous', 'More than one exact Revolut payment method matches the invoice');
  }
  const method = match.methods[0];
  if (!method) throw new RevolutDraftError('revolut_payment_method_not_found', 'No exact Revolut payment method matches the invoice');
  return { counterpartyId: match.counterparty.id, paymentMethodId: method.id };
}

function mapCounterpartyFieldValue(
  field: RevolutCounterpartyField,
  invoice: ValidatedInvoice,
  recipientType: RevolutRecipientType,
  providerFields: ProviderFieldValues = {},
  paymentRail?: string | null,
): unknown {
  const sameSupplier = !!invoice.invoice.supplierName
    && normalizeName(invoice.invoice.supplierName) === invoice.normalizedRecipientName;
  const address = {
    ...(invoice.recipientAddressLine1 ? { street_line1: invoice.recipientAddressLine1 } : {}),
    ...(invoice.recipientAddressCity ? { city: invoice.recipientAddressCity } : {}),
    ...(invoice.recipientAddressCountry ? { country: invoice.recipientAddressCountry } : {}),
    ...(invoice.recipientAddressPostCode ? { postcode: invoice.recipientAddressPostCode } : {}),
    ...(invoice.recipientAddressState ? { region: invoice.recipientAddressState } : {}),
  };
  const individualName = invoice.recipientFirstName && invoice.recipientLastName
    ? {
        first_name: invoice.recipientFirstName,
        last_name: invoice.recipientLastName,
      }
    : undefined;
  const known: Record<string, unknown> = {
    profile_type: recipientType,
    company_name: recipientType === 'business' ? invoice.recipientName : undefined,
    individual_name: recipientType === 'personal' ? individualName : undefined,
    first_name: recipientType === 'personal' ? invoice.recipientFirstName : undefined,
    last_name: recipientType === 'personal' ? invoice.recipientLastName : undefined,
    bank_country: invoice.country,
    currency: invoice.currency,
    iban: invoice.iban,
    bic: invoice.bic,
    bic_swift: invoice.bic,
    account_no: invoice.accountNumber,
    account_number: invoice.accountNumber,
    sort_code: invoice.routingCode,
    routing_number: invoice.routingCode,
    routing_code: invoice.routingCode,
    account_type: invoice.recipientAccountType,
    tax_id: sameSupplier ? invoice.invoice.supplierTaxId : undefined,
    registration_id: sameSupplier ? invoice.invoice.supplierRegistrationId : undefined,
    address: Object.keys(address).length > 0 ? address : undefined,
    route: paymentRail,
  };
  const direct = known[field.name];
  if (direct !== undefined && direct !== null) return direct;
  return providerFields[field.name];
}

export function selectCounterpartyRail(
  field: RevolutCounterpartyField | undefined,
  paymentRail: string | null | undefined,
  providerFields: ProviderFieldValues,
): string | undefined {
  if (!field) return paymentRail ?? providerFields.route;
  const options = (field.options ?? [])
    .map(option => option.value ?? option.name)
    .filter((option): option is string => Boolean(option));
  const supplied = paymentRail ?? providerFields.route;
  if (supplied) {
    if (options.length === 0) return supplied;
    const canonical = options.find(
      option => option.toLowerCase() === supplied.toLowerCase(),
    );
    if (canonical) return canonical;
    throw new RevolutDraftError(
      'revolut_counterparty_details_required',
      'The selected Revolut payment rail is not available for this recipient',
      {
        invalidFields: ['route'],
        ...(options.length > 0 ? { availableOptions: { route: options } } : {}),
      },
    );
  }
  if (options.length === 1) return options[0];
  throw new RevolutDraftError(
    'revolut_counterparty_details_required',
    'Revolut requires an explicit payment rail for this recipient',
    {
      missingFields: ['route'],
      ...(options.length > 0 ? { availableOptions: { route: options } } : {}),
    },
  );
}

export function buildCounterpartyRequest(
  fields: RevolutCounterpartyField[],
  invoice: ValidatedInvoice,
  recipientType: RevolutRecipientType,
  providerFields: ProviderFieldValues = {},
  paymentRail?: string | null,
): CreateRevolutCounterpartyRequest {
  const individualName = invoice.recipientFirstName && invoice.recipientLastName
    ? {
        first_name: invoice.recipientFirstName,
        last_name: invoice.recipientLastName,
      }
    : undefined;
  const request: CreateRevolutCounterpartyRequest = {
    profile_type: recipientType,
    ...(recipientType === 'business'
      ? { company_name: invoice.recipientName }
      : individualName ? { individual_name: individualName } : {}),
    bank_country: invoice.country,
    currency: invoice.currency,
  };
  const missing: string[] = [];
  const invalid: string[] = [];
  const availableOptions: Record<string, string[]> = {};
  const applicableFields = new Set(fields.map(field => field.name));
  const unknownProviderFields = Object.keys(providerFields).filter(
    field => !applicableFields.has(field),
  );
  if (unknownProviderFields.length > 0) {
    throw new RevolutDraftError(
      'revolut_counterparty_details_required',
      'Some supplied Revolut fields are not applicable to the current recipient requirements',
      { invalidFields: unknownProviderFields.sort() },
    );
  }

  for (const field of fields) {
    let value = mapCounterpartyFieldValue(
      field,
      invoice,
      recipientType,
      providerFields,
      paymentRail,
    );
    if (value === undefined || value === null || value === '') {
      if (field.required) {
        missing.push(field.name);
        const options = (field.options ?? [])
          .map(option => option.value ?? option.name ?? option.label)
          .filter((option): option is string => !!option);
        if (options.length > 0) availableOptions[field.name] = options;
      }
      continue;
    }
    const text = typeof value === 'string' ? value : undefined;
    const allowed = (field.options ?? [])
      .map(option => option.value ?? option.name)
      .filter((option): option is string => !!option);
    if (allowed.length > 0 && text !== undefined) {
      const normalizedText = text.toLowerCase();
      const canonical = allowed.find(option => option.toLowerCase() === normalizedText);
      if (canonical) {
        value = canonical;
      } else {
        invalid.push(field.name);
        availableOptions[field.name] = allowed;
      }
    }
    if (field.name !== 'first_name' && field.name !== 'last_name') {
      request[field.name] = value;
    }
  }

  if (missing.length > 0 || invalid.length > 0) {
    throw new RevolutDraftError(
      'revolut_counterparty_details_required',
      'The invoice does not satisfy current Revolut counterparty requirements',
      {
        missingFields: [...new Set(missing)].sort(),
        invalidFields: [...new Set(invalid)].sort(),
        ...(Object.keys(availableOptions).length > 0 ? { availableOptions } : {}),
      },
    );
  }
  return request;
}

async function verifyCounterparty(
  client: RevolutClient,
  id: string,
  invoice: ValidatedInvoice,
  recipientType: RevolutRecipientType,
  paymentRail: string | null | undefined,
): Promise<ResolvedCounterparty> {
  let counterparty: RevolutCounterparty;
  try {
    counterparty = await client.getCounterparty(id);
  } catch (error) {
    throw mapClientError(error, 'revolut_counterparty_verification_failed');
  }
  const name = counterparty.name ?? counterparty.company_name;
  if (!counterparty.id || counterparty.id !== id || !name
    || !sameRecipientName(name, invoice)
    || !counterpartyUsable(counterparty.state)
    || (counterparty.profile_type && counterparty.profile_type.toLowerCase() !== recipientType)) {
    throw new RevolutDraftError('revolut_counterparty_verification_failed', 'Revolut counterparty read-back did not match the requested recipient');
  }
  const methods = matchingMethods(counterparty, invoice, paymentRail);
  if (methods.length === 0) {
    throw new RevolutDraftError('revolut_payment_method_not_found', 'No exact payment method was present in Revolut counterparty read-back');
  }
  if (methods.length > 1) {
    throw new RevolutDraftError('revolut_payment_method_ambiguous', 'Revolut counterparty read-back contains more than one exact payment method');
  }
  return {
    counterpartyId: id,
    paymentMethodId: methods[0]!.id,
    singlePaymentMethod: (counterparty.accounts ?? []).length === 1,
  };
}

async function reserveCounterparty(
  engine: PaymentDraftDatabase,
  recipientFingerprint: string,
): Promise<{ owned: boolean; row: CounterpartyReceiptRow }> {
  return engine.transaction(async tx => {
    const inserted = await tx.executeRaw<CounterpartyReceiptRow>(
      `INSERT INTO invoice_agent_revolut_counterparty_receipts (recipient_fingerprint, status)
       VALUES ($1, 'creating')
       ON CONFLICT (recipient_fingerprint) DO NOTHING
       RETURNING recipient_fingerprint, status, counterparty_id, updated_at`,
      [recipientFingerprint],
    );
    if (inserted[0]) return { owned: true, row: inserted[0] };
    const rows = await tx.executeRaw<CounterpartyReceiptRow>(
      `SELECT recipient_fingerprint, status, counterparty_id, updated_at
       FROM invoice_agent_revolut_counterparty_receipts WHERE recipient_fingerprint = $1 FOR UPDATE`,
      [recipientFingerprint],
    );
    if (!rows[0]) throw new RevolutDraftError('revolut_provider_error', 'Counterparty receipt reservation failed');
    return { owned: false, row: rows[0] };
  });
}

async function updateCounterpartyReceipt(
  engine: PaymentDraftDatabase,
  recipientFingerprint: string,
  status: CounterpartyReceiptRow['status'],
  resolved?: { counterpartyId?: string },
): Promise<void> {
  await engine.executeRaw(
    `UPDATE invoice_agent_revolut_counterparty_receipts
     SET status = $2, counterparty_id = $3, updated_at = now()
     WHERE recipient_fingerprint = $1`,
    [recipientFingerprint, status, resolved?.counterpartyId || null],
  );
}

async function reconcileCounterparty(
  engine: PaymentDraftDatabase,
  client: RevolutClient,
  recipientFingerprint: string,
  invoice: ValidatedInvoice,
  recipientType: RevolutRecipientType,
  paymentRail: string | null | undefined,
): Promise<ResolvedCounterparty> {
  const matches = await safeProviderRead(() => findExactCounterparties(
    client,
    invoice,
    recipientType,
    paymentRail,
  ));
  const match = chooseExactCounterparty(matches);
  if (!match) {
    await updateCounterpartyReceipt(engine, recipientFingerprint, 'outcome_unknown');
    throw new RevolutDraftError('revolut_counterparty_outcome_unknown', 'Counterparty creation outcome requires operator resolution');
  }
  const verified = await verifyCounterparty(
    client,
    match.counterpartyId,
    invoice,
    recipientType,
    paymentRail,
  );
  await updateCounterpartyReceipt(engine, recipientFingerprint, 'created', verified);
  return verified;
}

export async function resolveCounterparty(
  engine: PaymentDraftDatabase,
  client: RevolutClient,
  invoice: ValidatedInvoice,
  recipientType: RevolutRecipientType,
  paymentRail: string | null | undefined,
  createRequest: CreateRevolutCounterpartyRequest | undefined,
  existing: ResolvedCounterparty | null,
): Promise<ResolvedCounterparty> {
  if (existing) {
    return verifyCounterparty(
      client,
      existing.counterpartyId,
      invoice,
      recipientType,
      paymentRail,
    );
  }
  if (!createRequest) {
    throw new RevolutDraftError(
      'revolut_provider_error',
      'Revolut counterparty request is unavailable',
    );
  }

  const recipientFingerprint = fingerprint(
    invoice.normalizedRecipientName,
    recipientType,
    invoice.country,
    invoice.currency,
    invoice.iban ?? '',
    invoice.bic ? canonicalBic(invoice.bic) : '',
    invoice.accountNumber ?? '',
    invoice.routingCode ?? '',
    paymentRail ?? '',
  );
  const reservation = await reserveCounterparty(engine, recipientFingerprint);
  if (!reservation.owned) {
    if (reservation.row.status === 'created' && reservation.row.counterparty_id) {
      const verified = await verifyCounterparty(
        client,
        reservation.row.counterparty_id,
        invoice,
        recipientType,
        paymentRail,
      );
      await updateCounterpartyReceipt(engine, recipientFingerprint, 'created', verified);
      return verified;
    }
    if (reservation.row.status === 'creating'
      && Date.now() - new Date(reservation.row.updated_at).getTime() < CREATING_STALE_MS) {
      throw new RevolutDraftError('revolut_counterparty_creation_in_progress', 'Counterparty creation is already in progress');
    }
    return reconcileCounterparty(
      engine,
      client,
      recipientFingerprint,
      invoice,
      recipientType,
      paymentRail,
    );
  }

  let created: RevolutCounterparty;
  try {
    created = await client.createCounterparty(createRequest);
  } catch (error) {
    if (error instanceof RevolutClientError && error.definitive && !error.outcomeUnknown) {
      await engine.executeRaw('DELETE FROM invoice_agent_revolut_counterparty_receipts WHERE recipient_fingerprint = $1 AND status = $2', [recipientFingerprint, 'creating']);
      throw mapClientError(
        error,
        error.status === 400 || error.status === 422
          ? 'revolut_counterparty_details_required'
          : 'revolut_provider_error',
      );
    }
    await updateCounterpartyReceipt(engine, recipientFingerprint, 'outcome_unknown');
    throw new RevolutDraftError('revolut_counterparty_outcome_unknown', 'Counterparty creation outcome requires operator resolution');
  }
  if (!created.id) {
    await updateCounterpartyReceipt(engine, recipientFingerprint, 'outcome_unknown');
    throw new RevolutDraftError('revolut_counterparty_outcome_unknown', 'Counterparty creation returned no verifiable ID');
  }
  try {
    const verified = await verifyCounterparty(
      client,
      created.id,
      invoice,
      recipientType,
      paymentRail,
    );
    await updateCounterpartyReceipt(engine, recipientFingerprint, 'created', verified);
    return verified;
  } catch (error) {
    await updateCounterpartyReceipt(engine, recipientFingerprint, 'outcome_unknown', {
      counterpartyId: created.id,
    });
    throw error;
  }
}

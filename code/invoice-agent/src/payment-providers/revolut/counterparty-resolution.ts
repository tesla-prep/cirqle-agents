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
  normalizeIdentifier,
  normalizeName,
  type ValidatedInvoice,
} from './invoice-validation.js';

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

function counterpartyUsable(state: string | undefined): boolean {
  return !state || state.toLowerCase() === 'created' || state.toLowerCase() === 'active';
}

function methodMatches(method: RevolutPaymentMethod, invoice: ValidatedInvoice): boolean {
  if (!counterpartyUsable(method.state) || method.currency.toUpperCase() !== invoice.currency) return false;
  const methodIban = method.iban ? normalizeIdentifier(method.iban) : undefined;
  if (invoice.iban) {
    if (methodIban !== invoice.iban) return false;
    if (invoice.bic && method.bic && normalizeIdentifier(method.bic) !== invoice.bic) return false;
    return true;
  }
  const account = method.account_no ? normalizeIdentifier(method.account_no) : undefined;
  const routing = method.routing_number ?? method.sort_code ?? method.routing_code;
  return account === invoice.accountNumber
    && !!routing
    && normalizeIdentifier(routing) === invoice.routingCode;
}

function matchingMethods(counterparty: RevolutCounterparty, invoice: ValidatedInvoice): RevolutPaymentMethod[] {
  return (counterparty.accounts ?? []).filter(method => methodMatches(method, invoice));
}

function counterpartyLookupFilters(
  invoice: ValidatedInvoice,
): Parameters<RevolutClient['listCounterparties']>[0] {
  const filters: Parameters<RevolutClient['listCounterparties']>[0] = {
    name: invoice.recipientName,
  };
  if (invoice.iban) {
    filters.iban = invoice.iban;
    if (invoice.bic) filters.bic = invoice.bic;
  } else if (invoice.country === 'GB') {
    if (invoice.accountNumber) filters.accountNo = invoice.accountNumber;
    if (invoice.routingCode) filters.sortCode = invoice.routingCode;
  }
  return filters;
}

export async function findExactCounterparties(client: RevolutClient, invoice: ValidatedInvoice): Promise<Array<{
  counterparty: RevolutCounterparty;
  methods: RevolutPaymentMethod[];
}>> {
  const rows = await client.listCounterparties(counterpartyLookupFilters(invoice));
  return rows.flatMap(counterparty => {
    const name = counterparty.name ?? counterparty.company_name;
    if (!name || normalizeName(name) !== invoice.normalizedRecipientName || !counterpartyUsable(counterparty.state)) return [];
    const methods = matchingMethods(counterparty, invoice);
    return methods.length > 0 ? [{ counterparty, methods }] : [];
  });
}

export function chooseExactCounterparty(
  matches: Awaited<ReturnType<typeof findExactCounterparties>>,
): ResolvedCounterparty | null {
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

export function mapCounterpartyFieldValue(
  field: RevolutCounterpartyField,
  invoice: ValidatedInvoice,
): unknown {
  const sameSupplier = !!invoice.invoice.supplierName
    && normalizeName(invoice.invoice.supplierName) === invoice.normalizedRecipientName;
  const known: Record<string, unknown> = {
    profile_type: 'business',
    company_name: invoice.recipientName,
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
    tax_id: sameSupplier ? invoice.invoice.supplierTaxId : undefined,
    registration_id: sameSupplier ? invoice.invoice.supplierRegistrationId : undefined,
    address: invoice.recipientAddressLine1 &&
        invoice.recipientAddressCity &&
        invoice.recipientAddressCountry &&
        invoice.recipientAddressPostCode
      ? {
          street_line1: invoice.recipientAddressLine1,
          city: invoice.recipientAddressCity,
          country: invoice.recipientAddressCountry,
          postcode: invoice.recipientAddressPostCode,
          ...(invoice.recipientAddressState
            ? { region: invoice.recipientAddressState }
            : {}),
        }
      : undefined,
  };
  const direct = known[field.name];
  if (direct !== undefined && direct !== null) return direct;
  const defaultOptions = (field.options ?? []).filter(option => option.default === true);
  if (defaultOptions.length === 1) {
    return defaultOptions[0]!.value ?? defaultOptions[0]!.name;
  }
  return undefined;
}

export function buildCounterpartyRequest(
  fields: RevolutCounterpartyField[],
  invoice: ValidatedInvoice,
): CreateRevolutCounterpartyRequest {
  const request: CreateRevolutCounterpartyRequest = {
    profile_type: 'business',
    company_name: invoice.recipientName,
    bank_country: invoice.country,
    currency: invoice.currency,
  };
  const missing: string[] = [];
  const invalid: string[] = [];
  const availableOptions: Record<string, string[]> = {};

  for (const field of fields) {
    if (field.name === 'address' && field.required) {
      const addressFields = [
        ['paymentRecipientAddressLine1', invoice.recipientAddressLine1],
        ['paymentRecipientAddressCity', invoice.recipientAddressCity],
        ['paymentRecipientAddressCountry', invoice.recipientAddressCountry],
        ['paymentRecipientAddressPostCode', invoice.recipientAddressPostCode],
      ] as const;
      const missingAddressFields = addressFields
        .filter(([, value]) => !value)
        .map(([name]) => name);
      if (missingAddressFields.length > 0) {
        missing.push(...missingAddressFields);
        continue;
      }
    }
    const value = mapCounterpartyFieldValue(field, invoice);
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
    if (field.regex && text !== undefined) {
      try {
        if (!new RegExp(field.regex).test(text)) invalid.push(field.name);
      } catch {
        invalid.push(field.name);
      }
    }
    if (field.options?.length && text !== undefined) {
      const allowed = field.options.map(option => option.value ?? option.name).filter(Boolean);
      if (allowed.length > 0 && !allowed.includes(text)) invalid.push(field.name);
    }
    request[field.name] = value;
  }

  if (invoice.iban) request.iban = invoice.iban;
  if (invoice.bic) request.bic = invoice.bic;
  if (!invoice.iban && invoice.accountNumber) request.account_no = invoice.accountNumber;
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
): Promise<ResolvedCounterparty> {
  let counterparty: RevolutCounterparty;
  try {
    counterparty = await client.getCounterparty(id);
  } catch (error) {
    throw mapClientError(error, 'revolut_counterparty_verification_failed');
  }
  const name = counterparty.name ?? counterparty.company_name;
  if (!counterparty.id || counterparty.id !== id || !name
    || normalizeName(name) !== invoice.normalizedRecipientName
    || !counterpartyUsable(counterparty.state)
    || (counterparty.profile_type && counterparty.profile_type.toLowerCase() !== 'business')) {
    throw new RevolutDraftError('revolut_counterparty_verification_failed', 'Revolut counterparty read-back did not match the requested business recipient');
  }
  const methods = matchingMethods(counterparty, invoice);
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
): Promise<ResolvedCounterparty> {
  const matches = await safeProviderRead(() => findExactCounterparties(client, invoice));
  const match = chooseExactCounterparty(matches);
  if (!match) {
    await updateCounterpartyReceipt(engine, recipientFingerprint, 'outcome_unknown');
    throw new RevolutDraftError('revolut_counterparty_outcome_unknown', 'Counterparty creation outcome requires operator resolution');
  }
  const verified = await verifyCounterparty(client, match.counterpartyId, invoice);
  await updateCounterpartyReceipt(engine, recipientFingerprint, 'created', verified);
  return verified;
}

export async function resolveCounterparty(
  engine: PaymentDraftDatabase,
  client: RevolutClient,
  invoice: ValidatedInvoice,
  fields: RevolutCounterpartyField[],
  existing: ResolvedCounterparty | null,
): Promise<ResolvedCounterparty> {
  if (existing) return verifyCounterparty(client, existing.counterpartyId, invoice);
  const createRequest = buildCounterpartyRequest(fields, invoice);

  const recipientFingerprint = fingerprint(
    invoice.normalizedRecipientName,
    invoice.country,
    invoice.currency,
    invoice.iban ?? '',
    invoice.accountNumber ?? '',
    invoice.routingCode ?? '',
  );
  const reservation = await reserveCounterparty(engine, recipientFingerprint);
  if (!reservation.owned) {
    if (reservation.row.status === 'created' && reservation.row.counterparty_id) {
      const verified = await verifyCounterparty(client, reservation.row.counterparty_id, invoice);
      await updateCounterpartyReceipt(engine, recipientFingerprint, 'created', verified);
      return verified;
    }
    if (reservation.row.status === 'creating'
      && Date.now() - new Date(reservation.row.updated_at).getTime() < CREATING_STALE_MS) {
      throw new RevolutDraftError('revolut_counterparty_creation_in_progress', 'Counterparty creation is already in progress');
    }
    return reconcileCounterparty(engine, client, recipientFingerprint, invoice);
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
    const verified = await verifyCounterparty(client, created.id, invoice);
    await updateCounterpartyReceipt(engine, recipientFingerprint, 'created', verified);
    return verified;
  } catch (error) {
    await updateCounterpartyReceipt(engine, recipientFingerprint, 'outcome_unknown', {
      counterpartyId: created.id,
    });
    throw error;
  }
}

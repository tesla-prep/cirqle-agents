import type { PaymentDraftDatabase } from '../database.js';
import type { PaymentDraftLogger } from '../shared/logger.js';
import {
  RevolutClient,
  RevolutClientError,
  getRevolutClient,
  type CreateRevolutPaymentDraftRequest,
  type RevolutCounterpartyField,
  type RevolutPaymentDraft,
} from './client.js';
import {
  buildCounterpartyRequest,
  chooseExactCounterparty,
  findExactCounterparties,
  resolveCounterparty,
  selectCounterpartyRail,
} from './counterparty-resolution.js';
import {
  CreateRevolutInvoicePaymentDraftInputSchema,
  type CreateRevolutInvoicePaymentDraftResult,
  type RevolutRecipientType,
} from './contracts.js';
import {
  draftMatches,
  loadDraftReceipt,
  reconcileDraft,
  reserveDraft,
  updateDraftReceipt,
} from './draft-idempotency.js';
import { RevolutDraftError, mapClientError, safeProviderRead } from './errors.js';
import { fingerprint } from './fingerprint.js';
import {
  canonicalBic,
  InvoicePaymentDataError,
  validateInvoice,
  type ValidatedInvoice,
} from '../shared/invoice-payment-data.js';

export { RevolutDraftError } from './errors.js';

const CREATING_STALE_MS = 5 * 60 * 1000;

interface WorkflowContext {
  engine: PaymentDraftDatabase;
  clientId: string;
  logger: PaymentDraftLogger;
}

function validatedInvoice(raw: Parameters<typeof validateInvoice>[0]): ValidatedInvoice {
  try {
    return validateInvoice(raw);
  } catch (error) {
    if (error instanceof InvoicePaymentDataError) {
      throw new RevolutDraftError('invalid_params', error.message, error.details);
    }
    throw error;
  }
}

function sourceAccountActive(state: string | undefined): boolean {
  return state?.toLowerCase() === 'active';
}

async function validateProviderPreconditions(
  client: RevolutClient,
  invoice: ValidatedInvoice,
  recipientType: RevolutRecipientType,
  transferReasonCode: string | null | undefined,
  needsCounterpartyCreate: boolean,
  paymentRail: string | null | undefined,
  providerFields: Readonly<Record<string, string>>,
): Promise<{
  sourceAccountId: string;
  fields: RevolutCounterpartyField[];
  paymentRail?: string;
  transferReasonCode?: string;
}> {
  const accounts = await safeProviderRead(() => client.listAccounts());
  const sourceAccounts = accounts.filter(account => sourceAccountActive(account.state) && account.currency.toUpperCase() === invoice.currency);
  if (sourceAccounts.length === 0) {
    throw new RevolutDraftError('revolut_source_account_not_found', 'No active Revolut source account matches the invoice currency');
  }
  if (sourceAccounts.length > 1) {
    throw new RevolutDraftError('revolut_source_account_ambiguous', 'More than one active Revolut source account matches the invoice currency');
  }

  let fields: RevolutCounterpartyField[] = [];
  if (needsCounterpartyCreate) {
    const countries = await safeProviderRead(() => client.listCounterpartyCountries());
    const supported = countries.some(country => country.country.toUpperCase() === invoice.country
      && country.currencies.some(currency => currency.toUpperCase() === invoice.currency));
    if (!supported) {
      throw new RevolutDraftError(
        'revolut_counterparty_details_required',
        'The recipient country and currency are not supported by current Revolut counterparty requirements',
        { missingFields: ['supportedCountryCurrency'] },
      );
    }
    fields = await safeProviderRead(() => client.listCounterpartyFields(
      invoice.country,
      invoice.currency,
      recipientType,
    ));
    const routeField = fields.find(field => field.name === 'route');
    const route = selectCounterpartyRail(routeField, paymentRail, providerFields);
    if (routeField && route) {
      const routeFields = await safeProviderRead(() => client.listCounterpartyFields(
        invoice.country,
        invoice.currency,
        recipientType,
        String(route),
      ));
      fields = [...new Map(
        [...fields, ...routeFields].map(field => [field.name, field]),
      ).values()];
    }
    paymentRail = route ?? paymentRail;
  }

  const reasons = (await safeProviderRead(() => client.listTransferReasons()))
    .filter(reason => (!reason.country || reason.country.toUpperCase() === invoice.country)
      && (!reason.currency || reason.currency.toUpperCase() === invoice.currency));
  if (reasons.length === 0) {
    if (transferReasonCode) {
      throw new RevolutDraftError('revolut_transfer_reason_invalid', 'The supplied transfer reason is not valid for this payment');
    }
    return {
      sourceAccountId: sourceAccounts[0]!.id,
      fields,
      ...(paymentRail ? { paymentRail } : {}),
    };
  }
  if (!transferReasonCode) {
    throw new RevolutDraftError(
      'revolut_transfer_reason_required',
      'Revolut requires a transfer reason for this payment',
      { options: reasons.map(reason => ({ code: reason.code, description: reason.description })) },
    );
  }
  const reason = reasons.find(candidate => candidate.code === transferReasonCode);
  if (!reason) throw new RevolutDraftError('revolut_transfer_reason_invalid', 'The supplied transfer reason is not currently valid for this payment');
  return {
    sourceAccountId: sourceAccounts[0]!.id,
    fields,
    ...(paymentRail ? { paymentRail } : {}),
    transferReasonCode: reason.code,
  };
}

export async function createRevolutInvoicePaymentDraft(
  rawInput: unknown,
  context: WorkflowContext,
): Promise<CreateRevolutInvoicePaymentDraftResult> {
  const parsed = CreateRevolutInvoicePaymentDraftInputSchema.safeParse(rawInput);
  if (!parsed.success) throw new RevolutDraftError('invalid_params', 'Invalid create_revolut_invoice_payment_draft input');
  const input = parsed.data;
  const invoice = validatedInvoice(input.invoice);
  const inputFingerprint = fingerprint(
    invoice.normalizedRecipientName,
    invoice.amountText,
    invoice.currency,
    invoice.reference,
    invoice.iban ?? '',
    invoice.bic ? canonicalBic(invoice.bic) : '',
    invoice.accountNumber ?? '',
    invoice.routingCode ?? '',
    invoice.country,
    input.recipientType,
    input.paymentRail ?? '',
    JSON.stringify(Object.entries(input.providerFields).sort(([left], [right]) =>
      left.localeCompare(right))),
    input.transferReasonCode ?? '',
    input.savedRecipient ? `${input.savedRecipient.providerRecipientId}:${input.savedRecipient.providerMethodId ?? ''}` : '',
  );
  const priorReceipt = await loadDraftReceipt(
    context.engine,
    context.clientId,
    input.inputRevisionId,
  );
  if (priorReceipt) {
    if (priorReceipt.input_fingerprint !== inputFingerprint) {
      throw new RevolutDraftError('idempotency_conflict', 'This invoice revision was already used with different canonical payment data');
    }
    if (priorReceipt.status === 'created' && priorReceipt.draft_id) {
      context.logger.info(`revolut_draft client=${fingerprint(context.clientId).slice(0, 12)} revision=${fingerprint(input.inputRevisionId).slice(0, 12)} category=draft_created replay=true`);
      return {
        schemaVersion: '1',
        inputRevisionId: input.inputRevisionId,
        status: 'draft_created',
        provider: 'revolut',
        draftId: priorReceipt.draft_id,
        idempotentReplay: true,
      };
    }
    if (priorReceipt.status === 'creating'
      && Date.now() - new Date(priorReceipt.updated_at).getTime() < CREATING_STALE_MS) {
      throw new RevolutDraftError('draft_creation_in_progress', 'Payment draft creation is already in progress');
    }
  }
  let client: RevolutClient;
  try {
    client = getRevolutClient();
  } catch (error) {
    throw mapClientError(error);
  }
  const existingCounterparty = chooseExactCounterparty(
    await safeProviderRead(() => findExactCounterparties(
      client,
      invoice,
      input.recipientType,
      input.paymentRail,
    )),
    input.savedRecipient,
  );
  const preconditions = await validateProviderPreconditions(
    client,
    invoice,
    input.recipientType,
    input.transferReasonCode,
    !existingCounterparty,
    input.paymentRail,
    input.providerFields,
  );
  const counterparty = await resolveCounterparty(
    context.engine,
    client,
    invoice,
    input.recipientType,
    preconditions.paymentRail ?? input.paymentRail,
    existingCounterparty
      ? undefined
      : buildCounterpartyRequest(
          preconditions.fields,
          invoice,
          input.recipientType,
          input.providerFields,
          preconditions.paymentRail ?? input.paymentRail,
        ),
    existingCounterparty,
  );

  const marker = `ia-${fingerprint(context.clientId, input.inputRevisionId).slice(0, 24)}`;
  const title = `Invoice payment ${marker}`;
  const request: CreateRevolutPaymentDraftRequest = {
    title,
    payments: [{
      account_id: preconditions.sourceAccountId,
      receiver: {
        counterparty_id: counterparty.counterpartyId,
        account_id: counterparty.paymentMethodId,
      },
      amount: invoice.amountNumber,
      currency: invoice.currency,
      reference: invoice.reference,
      ...(preconditions.transferReasonCode ? { transfer_reason_code: preconditions.transferReasonCode } : {}),
    }],
  };
  const requestFingerprint = fingerprint(
    invoice.normalizedRecipientName,
    invoice.amountText,
    invoice.currency,
    invoice.reference,
    preconditions.sourceAccountId,
    counterparty.counterpartyId,
    counterparty.paymentMethodId,
    preconditions.transferReasonCode ?? '',
  );
  const reservation = await reserveDraft(
    context.engine,
    context.clientId,
    input.inputRevisionId,
    inputFingerprint,
    requestFingerprint,
  );
  if (!reservation.owned) {
    if (reservation.row.input_fingerprint !== inputFingerprint) {
      throw new RevolutDraftError('idempotency_conflict', 'This invoice revision was already used with different canonical payment data');
    }
    if (reservation.row.request_fingerprint !== requestFingerprint) {
      throw new RevolutDraftError('idempotency_conflict', 'This invoice revision was already used with different canonical payment data');
    }
    if (reservation.row.status === 'created' && reservation.row.draft_id) {
      context.logger.info(`revolut_draft client=${fingerprint(context.clientId).slice(0, 12)} revision=${fingerprint(input.inputRevisionId).slice(0, 12)} category=draft_created replay=true`);
      return {
        schemaVersion: '1',
        inputRevisionId: input.inputRevisionId,
        status: 'draft_created',
        provider: 'revolut',
        draftId: reservation.row.draft_id,
        idempotentReplay: true,
      };
    }
    if (reservation.row.status === 'creating'
      && Date.now() - new Date(reservation.row.updated_at).getTime() < CREATING_STALE_MS) {
      throw new RevolutDraftError('draft_creation_in_progress', 'Payment draft creation is already in progress');
    }
    const draftId = await reconcileDraft(
      context.engine,
      client,
      reservation.row,
      request,
      counterparty.singlePaymentMethod === true,
    );
    context.logger.info(`revolut_draft client=${fingerprint(context.clientId).slice(0, 12)} revision=${fingerprint(input.inputRevisionId).slice(0, 12)} category=draft_created replay=true`);
    return {
      schemaVersion: '1',
      inputRevisionId: input.inputRevisionId,
      status: 'draft_created',
      provider: 'revolut',
      draftId,
      idempotentReplay: true,
    };
  }

  let created: RevolutPaymentDraft;
  try {
    created = await client.createPaymentDraft(request);
  } catch (error) {
    if (error instanceof RevolutClientError && error.definitive && !error.outcomeUnknown) {
      await context.engine.executeRaw(
        `DELETE FROM invoice_agent_revolut_draft_receipts
         WHERE oauth_client_id = $1 AND input_revision_id = $2 AND status = $3`,
        [context.clientId, input.inputRevisionId, 'creating'],
      );
      throw mapClientError(error);
    }
    await updateDraftReceipt(context.engine, context.clientId, input.inputRevisionId, 'outcome_unknown');
    throw new RevolutDraftError('revolut_draft_outcome_unknown', 'Payment draft creation outcome requires operator resolution');
  }
  if (!created.id) {
    await updateDraftReceipt(context.engine, context.clientId, input.inputRevisionId, 'outcome_unknown');
    throw new RevolutDraftError('revolut_draft_outcome_unknown', 'Payment draft creation returned no verifiable ID');
  }

  let readBack: RevolutPaymentDraft;
  try {
    readBack = await client.getPaymentDraft(created.id);
  } catch {
    await updateDraftReceipt(context.engine, context.clientId, input.inputRevisionId, 'outcome_unknown', created.id);
    throw new RevolutDraftError('revolut_draft_verification_failed', 'Payment draft could not be verified by provider read-back');
  }
  if (!draftMatches(readBack, request, counterparty.singlePaymentMethod === true)) {
    await updateDraftReceipt(context.engine, context.clientId, input.inputRevisionId, 'outcome_unknown', created.id);
    throw new RevolutDraftError('revolut_draft_verification_failed', 'Payment draft read-back did not match the canonical request');
  }
  await updateDraftReceipt(context.engine, context.clientId, input.inputRevisionId, 'created', created.id);
  context.logger.info(`revolut_draft client=${fingerprint(context.clientId).slice(0, 12)} revision=${fingerprint(input.inputRevisionId).slice(0, 12)} category=draft_created replay=false`);
  return {
    schemaVersion: '1',
    inputRevisionId: input.inputRevisionId,
    status: 'draft_created',
    provider: 'revolut',
    draftId: created.id,
    idempotentReplay: false,
  };
}

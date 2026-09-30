import type { InvoiceData } from '../invoice-domain.js';
import {
  PaymentDraftToolError,
  type PaymentDraftProvider,
  type PaymentRecipientType,
} from '../payment-draft-domain.js';
import type { MercuryRecipient } from './mercury/client.js';
import { activeRecipient } from './mercury/workflow.js';
import type { RevolutCounterparty } from './revolut/client.js';
import { counterpartyUsable } from './revolut/counterparty-resolution.js';
import type { SavedRecipientSelection } from './shared/contracts.js';
import {
  bicMatches,
  normalizeBusinessName,
  normalizeIdentifier,
  validIban,
} from './shared/invoice-payment-data.js';
import type { WiseRecipient } from './wise/client.js';
import { wiseIdentifier } from './wise/workflow.js';

// Model decides whether an invoice payee is a saved recipient; code keeps the account.
//
//   list_saved_payment_recipients ──► names + account last 4 ──► model picks savedRecipientId
//   create_*_draft(savedRecipientId) ──► applySavedRecipient:
//       invoice account present and different ──► saved_recipient_account_mismatch
//                                                  until the user confirms it
//       otherwise ──► invoice takes the saved name and identifiers, the provider
//                     workflow reuses exactly that saved recipient
//   create_*_draft(invoice account, no id) ──► reuse the saved account if it exists;
//       a namesake with another account ──► mismatch until the user confirms

export interface SavedPaymentRecipient {
  savedRecipientId: string;
  providerRecipientId: string;
  providerMethodId: string | null;
  name: string;
  recipientType: PaymentRecipientType | null;
  currency: string;
  bankCountry: string | null;
  paymentRail: string | null;
  iban: string | null;
  accountNumber: string | null;
  routingCode: string | null;
  bicSwift: string | null;
}

// What the model sees: enough to recognize the payee, never a full account number.
export type SavedPaymentRecipientView = Pick<
  SavedPaymentRecipient,
  'savedRecipientId' | 'name' | 'recipientType' | 'currency' | 'bankCountry' | 'paymentRail'
> & { accountLast4: string | null };

export interface DraftRecipientSummary {
  invoiceRecipientName: string | null;
  savedRecipientName: string | null;
  accountLast4: string | null;
  newRecipient: boolean;
}

type ProviderRecord = Record<string, unknown>;

function record(value: unknown): ProviderRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as ProviderRecord : {};
}

function identifier(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? normalizeIdentifier(value) : null;
}

function countryCode(value: unknown): string | null {
  const code = identifier(value);
  return code && /^[A-Z]{2}$/.test(code) ? code : null;
}

function recipientTypeOf(value: unknown): PaymentRecipientType | null {
  const type = typeof value === 'string' ? value.toLowerCase() : '';
  if (type === 'business') return 'business';
  if (['personal', 'person', 'private'].includes(type)) return 'personal';
  return null;
}

function last4(value: string | null | undefined): string | null {
  return value ? value.slice(-4) : null;
}

function accountOf(recipient: SavedPaymentRecipient): string | null {
  return recipient.iban ?? recipient.accountNumber;
}

export function savedRecipientView(recipient: SavedPaymentRecipient): SavedPaymentRecipientView {
  return {
    savedRecipientId: recipient.savedRecipientId,
    name: recipient.name,
    recipientType: recipient.recipientType,
    currency: recipient.currency,
    bankCountry: recipient.bankCountry,
    paymentRail: recipient.paymentRail,
    accountLast4: last4(accountOf(recipient)),
  };
}

// A bank can hold one payee twice ("BSR Technology Inc" and "BSR Technology Inc."
// with the same account). The model sees each account once, so it never asks which
// duplicate to pay; paying either one reaches the same account.
export function distinctSavedRecipients(
  saved: readonly SavedPaymentRecipient[],
): SavedPaymentRecipient[] {
  const accounts = new Set<string>();
  return saved.filter(recipient => {
    if (!accountOf(recipient)) return true;
    const account = [recipient.currency, recipient.iban, recipient.accountNumber, recipient.routingCode, recipient.paymentRail].join('|');
    if (accounts.has(account)) return false;
    accounts.add(account);
    return true;
  });
}

export function revolutSavedRecipients(
  counterparties: readonly RevolutCounterparty[],
  currency: string,
): SavedPaymentRecipient[] {
  return counterparties.flatMap(counterparty => {
    const name = counterparty.name ?? counterparty.company_name;
    if (!name || !counterpartyUsable(counterparty.state)) return [];
    return (counterparty.accounts ?? [])
      .filter(method => counterpartyUsable(method.state) && method.currency.toUpperCase() === currency)
      .map(method => ({
        savedRecipientId: `revolut:${counterparty.id}:${method.id}`,
        providerRecipientId: counterparty.id,
        providerMethodId: method.id,
        name,
        recipientType: recipientTypeOf(counterparty.profile_type),
        currency,
        bankCountry: countryCode(method.bank_country),
        paymentRail: method.route ?? null,
        iban: identifier(method.iban),
        accountNumber: identifier(method.account_no),
        routingCode: identifier(method.routing_number ?? method.sort_code ?? method.routing_code),
        bicSwift: identifier(method.bic),
      }));
  });
}

const MERCURY_RAIL_ROUTING = [
  ['ach', 'electronicRoutingInfo'],
  ['domesticWire', 'domesticWireRoutingInfo'],
  ['internationalWire', 'internationalWireRoutingInfo'],
] as const;

export function mercurySavedRecipients(
  recipients: readonly MercuryRecipient[],
): SavedPaymentRecipient[] {
  return recipients.filter(activeRecipient).flatMap(recipient => MERCURY_RAIL_ROUTING.flatMap(([rail, field]) => {
    const routing = record(recipient.raw[field]);
    if (!recipient.name || Object.keys(routing).length === 0) return [];
    const international = rail === 'internationalWire';
    // Mercury returns a non-IBAN international account number in `iban`.
    const internationalAccount = international ? identifier(routing.iban) : null;
    const isIban = internationalAccount !== null && validIban(internationalAccount);
    return [{
      savedRecipientId: `mercury:${recipient.id}:${rail}`,
      providerRecipientId: recipient.id,
      providerMethodId: rail,
      name: recipient.name,
      recipientType: typeof recipient.raw.isBusiness === 'boolean'
        ? (recipient.raw.isBusiness ? 'business' : 'personal')
        : null,
      currency: 'USD',
      bankCountry: international ? countryCode(record(routing.bankDetails).bankCountry) : 'US',
      paymentRail: rail,
      iban: isIban ? internationalAccount : null,
      accountNumber: international
        ? (isIban ? null : internationalAccount)
        : identifier(routing.accountNumber),
      routingCode: international ? null : identifier(routing.routingNumber),
      bicSwift: international ? identifier(routing.swiftCode) : null,
    }];
  }));
}

export function wiseSavedRecipients(
  recipients: readonly WiseRecipient[],
  currency: string,
): SavedPaymentRecipient[] {
  return recipients.filter(recipient => recipient.active).map(recipient => ({
    savedRecipientId: `wise:${recipient.id}`,
    providerRecipientId: recipient.id,
    providerMethodId: null,
    name: recipient.name,
    recipientType: recipientTypeOf(recipient.raw.legalEntityType ?? record(recipient.raw.details).legalType),
    currency,
    bankCountry: countryCode(recipient.raw.country),
    paymentRail: typeof recipient.raw.type === 'string' ? recipient.raw.type : null,
    iban: wiseIdentifier(recipient, ['details', 'iban'], ['iban']) ?? null,
    accountNumber: wiseIdentifier(recipient, ['details', 'accountNumber'], ['accountNumber']) ?? null,
    routingCode: wiseIdentifier(
      recipient,
      ['details', 'abartn'],
      ['details', 'routingNumber'],
      ['details', 'routingCode'],
      ['details', 'sortCode'],
    ) ?? null,
    bicSwift: wiseIdentifier(
      recipient,
      ['details', 'bic'],
      ['details', 'swift'],
      ['details', 'swiftCode'],
      ['bic'],
      ['swiftCode'],
    ) ?? null,
  }));
}

function invoiceAccount(invoice: InvoiceData): string | null {
  return identifier(invoice.iban) ?? identifier(invoice.accountNumber);
}

function sameAccount(recipient: SavedPaymentRecipient, invoice: InvoiceData): boolean {
  const iban = identifier(invoice.iban);
  const accountNumber = identifier(invoice.accountNumber);
  const routingCode = identifier(invoice.routingCode);
  const bic = identifier(invoice.bicSwift);
  if (iban ? recipient.iban !== iban : !accountNumber || recipient.accountNumber !== accountNumber) return false;
  if (routingCode && recipient.routingCode && recipient.routingCode !== routingCode) return false;
  return !bic || !recipient.bicSwift || bicMatches(recipient.bicSwift, bic);
}

function sameName(recipient: SavedPaymentRecipient, invoice: InvoiceData): boolean {
  return normalizeBusinessName(recipient.name) === normalizeBusinessName(invoice.paymentRecipientName ?? '');
}

function accountMismatch(
  provider: PaymentDraftProvider,
  invoice: InvoiceData,
  saved: readonly SavedPaymentRecipient[],
): PaymentDraftToolError {
  const savedAccounts = saved
    .map(recipient => `"${recipient.name}" (account ending ${last4(accountOf(recipient)) ?? 'unknown'})`)
    .join(', ');
  return new PaymentDraftToolError(
    provider,
    'saved_recipient_account_mismatch',
    `The invoice account ending ${last4(invoiceAccount(invoice))} differs from the saved ${provider} recipient ${savedAccounts}. ` +
      'The bank details may have changed or the invoice may be fraudulent. Tell the user, and call the tool again with ' +
      'confirmNewRecipient true only after the user explicitly confirms the new bank details.',
    { invalidFields: [identifier(invoice.iban) ? 'iban' : 'accountNumber'] },
  );
}

export interface AppliedSavedRecipient {
  invoice: InvoiceData;
  savedRecipient?: SavedRecipientSelection;
  recipientType?: PaymentRecipientType;
  paymentRail?: string;
  recipient: DraftRecipientSummary;
}

export function applySavedRecipient(options: {
  provider: PaymentDraftProvider;
  invoice: InvoiceData;
  saved: readonly SavedPaymentRecipient[];
  savedRecipientId?: string | undefined;
  confirmNewRecipient?: boolean | undefined;
}): AppliedSavedRecipient {
  const { provider, invoice, saved } = options;
  const summary = (recipient: SavedPaymentRecipient | null): DraftRecipientSummary => ({
    invoiceRecipientName: invoice.paymentRecipientName,
    savedRecipientName: recipient?.name ?? null,
    accountLast4: last4(recipient ? accountOf(recipient) : invoiceAccount(invoice)),
    newRecipient: recipient === null,
  });
  const pay = (recipient: SavedPaymentRecipient): AppliedSavedRecipient => ({
    invoice: {
      ...invoice,
      paymentRecipientName: recipient.name,
      iban: recipient.iban,
      accountNumber: recipient.accountNumber,
      routingCode: recipient.routingCode,
      bicSwift: recipient.bicSwift,
      bankCountry: recipient.bankCountry ?? invoice.bankCountry,
    },
    savedRecipient: {
      providerRecipientId: recipient.providerRecipientId,
      providerMethodId: recipient.providerMethodId,
    },
    ...(recipient.recipientType ? { recipientType: recipient.recipientType } : {}),
    ...(recipient.paymentRail ? { paymentRail: recipient.paymentRail } : {}),
    recipient: summary(recipient),
  });

  if (options.savedRecipientId) {
    const chosen = saved.find(recipient => recipient.savedRecipientId === options.savedRecipientId);
    if (!chosen) {
      throw new PaymentDraftToolError(
        provider,
        'saved_recipient_not_found',
        `No saved ${provider} recipient has this savedRecipientId. List the saved recipients again.`,
      );
    }
    if (invoiceAccount(invoice) && !sameAccount(chosen, invoice)) {
      if (!options.confirmNewRecipient) throw accountMismatch(provider, invoice, [chosen]);
      // The user confirmed the invoice account instead of the saved one.
      return { invoice, recipient: summary(null) };
    }
    return pay(chosen);
  }
  if (!invoiceAccount(invoice)) return { invoice, recipient: summary(null) };

  const byAccount = saved.filter(recipient => sameAccount(recipient, invoice));
  const savedAccount = byAccount.find(recipient => sameName(recipient, invoice)) ?? byAccount[0];
  if (savedAccount) return pay(savedAccount);

  const namesakes = saved.filter(recipient => sameName(recipient, invoice));
  if (namesakes.length > 0 && !options.confirmNewRecipient) {
    throw accountMismatch(provider, invoice, namesakes);
  }
  return { invoice, recipient: summary(null) };
}

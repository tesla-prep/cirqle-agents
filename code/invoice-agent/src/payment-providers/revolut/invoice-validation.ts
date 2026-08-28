import type { InvoiceData } from '../../invoice-domain.js';
import { hasControlCharacters } from '../shared/text.js';
import { RevolutDraftError } from './errors.js';

export interface ValidatedInvoice {
  invoice: InvoiceData;
  recipientName: string;
  normalizedRecipientName: string;
  amountText: string;
  amountNumber: number;
  currency: string;
  reference: string;
  iban?: string | undefined;
  bic?: string | undefined;
  accountNumber?: string | undefined;
  routingCode?: string | undefined;
  country: string;
  recipientEmail?: string | undefined;
  recipientAccountType?: 'CHECKING' | 'SAVINGS' | undefined;
  recipientAddressLine1?: string | undefined;
  recipientAddressCity?: string | undefined;
  recipientAddressState?: string | undefined;
  recipientAddressPostCode?: string | undefined;
  recipientAddressCountry?: string | undefined;
}

export function normalizeName(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-US');
}

const BUSINESS_SUFFIXES = new Set([
  'co', 'company', 'corp', 'corporation', 'inc', 'incorporated', 'llc', 'llp', 'ltd', 'limited', 'plc',
]);

export function normalizeBusinessName(value: string): string {
  const tokens = normalizeName(value)
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  while (tokens.length > 1 && BUSINESS_SUFFIXES.has(tokens.at(-1) ?? '')) tokens.pop();
  return tokens.join(' ');
}

export function normalizeIdentifier(value: string): string {
  return value.replace(/[\s-]/g, '').toUpperCase();
}

export function canonicalDecimal(value: string): string | null {
  if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) return null;
  const [integer, fraction = ''] = value.split('.');
  const trimmedFraction = fraction.replace(/0+$/, '');
  return trimmedFraction ? `${integer!}.${trimmedFraction}` : integer!;
}

function exactJsonNumber(value: string): { text: string; number: number } | null {
  const text = canonicalDecimal(value);
  if (!text || text === '0') return null;
  const number = Number(text);
  if (!Number.isFinite(number) || number <= 0) return null;
  const serialized = JSON.stringify(number);
  if (!serialized || /e/i.test(serialized) || canonicalDecimal(serialized) !== text) return null;
  return { text, number };
}

function validIban(value: string): boolean {
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(value)) return false;
  const rearranged = `${value.slice(4)}${value.slice(0, 4)}`;
  let remainder = 0;
  for (const char of rearranged) {
    const digits = /\d/.test(char) ? char : String(char.charCodeAt(0) - 55);
    for (const digit of digits) remainder = (remainder * 10 + Number(digit)) % 97;
  }
  return remainder === 1;
}

function validAbaRouting(value: string): boolean {
  if (!/^\d{9}$/.test(value) || /^0{9}$/.test(value)) return false;
  const digits = [...value].map(Number);
  return (3 * (digits[0]! + digits[3]! + digits[6]!)
    + 7 * (digits[1]! + digits[4]! + digits[7]!)
    + digits[2]! + digits[5]! + digits[8]!) % 10 === 0;
}

export function validateInvoice(invoice: InvoiceData): ValidatedInvoice {
  const recipientName = invoice.paymentRecipientName?.trim();
  const exactAmount = invoice.amount ? exactJsonNumber(invoice.amount.trim()) : null;
  const currency = invoice.currency?.trim();
  const reference = invoice.paymentReference?.trim();
  if (!recipientName || !exactAmount || !currency || !reference) {
    throw new RevolutDraftError(
      'invalid_params',
      'Invoice must contain paymentRecipientName, a positive exact decimal amount, currency, and paymentReference',
    );
  }
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new RevolutDraftError(
      'invalid_params',
      'Invoice currency must be an uppercase ISO currency code',
      { invalidFields: ['currency'] },
    );
  }
  if (reference.length > 140 || hasControlCharacters(reference)) {
    throw new RevolutDraftError(
      'invalid_params',
      'Invoice paymentReference is invalid or too long',
      { invalidFields: ['paymentReference'] },
    );
  }

  const iban = invoice.iban ? normalizeIdentifier(invoice.iban) : undefined;
  const bic = invoice.bicSwift ? normalizeIdentifier(invoice.bicSwift) : undefined;
  const accountNumber = invoice.accountNumber ? normalizeIdentifier(invoice.accountNumber) : undefined;
  const routingCode = invoice.routingCode ? normalizeIdentifier(invoice.routingCode) : undefined;
  const bankCountry = invoice.bankCountry?.trim().toUpperCase();
  const recipientEmail = invoice.paymentRecipientEmail?.trim().toLowerCase();
  const rawRecipientAccountType = invoice.paymentRecipientAccountType?.trim().toUpperCase();
  const recipientAccountType = rawRecipientAccountType === 'CHECKING' || rawRecipientAccountType === 'SAVINGS'
    ? rawRecipientAccountType
    : undefined;
  const recipientAddressLine1 = invoice.paymentRecipientAddressLine1?.trim();
  const recipientAddressCity = invoice.paymentRecipientAddressCity?.trim();
  const recipientAddressState = invoice.paymentRecipientAddressState?.trim();
  const recipientAddressPostCode = invoice.paymentRecipientAddressPostCode?.trim();
  const recipientAddressCountry = invoice.paymentRecipientAddressCountry?.trim().toUpperCase();
  if (iban && !validIban(iban)) {
    throw new RevolutDraftError(
      'invalid_params',
      'Invoice IBAN is invalid',
      { invalidFields: ['iban'] },
    );
  }
  if (bic && !/^[A-Z]{6}[A-Z0-9]{2}(?:[A-Z0-9]{3})?$/.test(bic)) {
    throw new RevolutDraftError(
      'invalid_params',
      'Invoice BIC/SWIFT is invalid',
      { invalidFields: ['bicSwift'] },
    );
  }
  if (!iban && (!accountNumber || !routingCode)) {
    throw new RevolutDraftError('invalid_params', 'Invoice must contain IBAN or accountNumber with routingCode');
  }
  if (accountNumber && !/^[A-Z0-9]{3,34}$/.test(accountNumber)) {
    throw new RevolutDraftError(
      'invalid_params',
      'Invoice accountNumber is invalid',
      { invalidFields: ['accountNumber'] },
    );
  }
  if (routingCode && !/^[A-Z0-9]{3,20}$/.test(routingCode)) {
    throw new RevolutDraftError(
      'invalid_params',
      'Invoice routingCode is invalid',
      { invalidFields: ['routingCode'] },
    );
  }
  if (bankCountry === 'US' && routingCode && !validAbaRouting(routingCode)) {
    throw new RevolutDraftError(
      'invalid_params',
      'Invoice routingCode is not a valid US ABA routing number',
      { invalidFields: ['routingCode'] },
    );
  }
  if (bankCountry && !/^[A-Z]{2}$/.test(bankCountry)) {
    throw new RevolutDraftError(
      'invalid_params',
      'Invoice bankCountry must be a two-letter ISO country code',
      { invalidFields: ['bankCountry'] },
    );
  }
  if (recipientEmail && !/^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i.test(recipientEmail)) {
    throw new RevolutDraftError(
      'invalid_params',
      'Invoice paymentRecipientEmail is invalid',
      { invalidFields: ['paymentRecipientEmail'] },
    );
  }
  if (rawRecipientAccountType && !recipientAccountType) {
    throw new RevolutDraftError(
      'invalid_params',
      'Invoice paymentRecipientAccountType is invalid',
      { invalidFields: ['paymentRecipientAccountType'] },
    );
  }
  if (recipientAddressCountry && !/^[A-Z]{2}$/.test(recipientAddressCountry)) {
    throw new RevolutDraftError(
      'invalid_params',
      'Invoice paymentRecipientAddressCountry must be a two-letter ISO country code',
      { invalidFields: ['paymentRecipientAddressCountry'] },
    );
  }
  if (recipientAddressCountry === 'US' && recipientAddressState && !/^[A-Za-z]{2}$/.test(recipientAddressState)) {
    throw new RevolutDraftError(
      'invalid_params',
      'Invoice US paymentRecipientAddressState is invalid',
      { invalidFields: ['paymentRecipientAddressState'] },
    );
  }

  const ibanCountry = iban?.slice(0, 2);
  const bicCountry = bic?.slice(4, 6);
  const routingCountry = routingCode && validAbaRouting(routingCode) ? 'US' : undefined;
  const countries = [bankCountry, ibanCountry, bicCountry, routingCountry].filter(Boolean);
  if (new Set(countries).size > 1) {
    throw new RevolutDraftError('invalid_params', 'Invoice bank country conflicts with the validated bank identifiers');
  }
  const country = bankCountry ?? ibanCountry ?? bicCountry ?? routingCountry;
  if (!country) {
    throw new RevolutDraftError(
      'revolut_counterparty_details_required',
      'A bank country cannot be determined from the validated invoice identifiers',
      { missingFields: ['bankCountry'] },
    );
  }

  return {
    invoice,
    recipientName,
    normalizedRecipientName: normalizeName(recipientName),
    amountText: exactAmount.text,
    amountNumber: exactAmount.number,
    currency,
    reference,
    iban,
    bic,
    accountNumber,
    routingCode,
    country,
    recipientEmail,
    recipientAccountType,
    recipientAddressLine1,
    recipientAddressCity,
    recipientAddressState: recipientAddressState?.toUpperCase(),
    recipientAddressPostCode,
    recipientAddressCountry,
  };
}

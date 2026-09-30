import type { InvoiceData } from '../../invoice-domain.js';
import { hasControlCharacters } from './text.js';

export interface ValidatedInvoice {
  invoice: InvoiceData;
  recipientName: string;
  normalizedRecipientName: string;
  recipientFirstName?: string | undefined;
  recipientLastName?: string | undefined;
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
  recipientAccountType?: string | undefined;
  recipientAddressLine1?: string | undefined;
  recipientAddressCity?: string | undefined;
  recipientAddressState?: string | undefined;
  recipientAddressPostCode?: string | undefined;
  recipientAddressCountry?: string | undefined;
}

export class InvoicePaymentDataError extends Error {
  constructor(
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'InvoicePaymentDataError';
  }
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

export function canonicalBic(value: string): string {
  const normalized = normalizeIdentifier(value);
  return normalized.length === 11 && normalized.endsWith('XXX')
    ? normalized.slice(0, 8)
    : normalized;
}

export function bicMatches(left: string, right: string): boolean {
  return canonicalBic(left) === canonicalBic(right);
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

export function validIban(value: string): boolean {
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(value)) return false;
  const rearranged = `${value.slice(4)}${value.slice(0, 4)}`;
  let remainder = 0;
  for (const char of rearranged) {
    const digits = /\d/.test(char) ? char : String(char.charCodeAt(0) - 55);
    for (const digit of digits) remainder = (remainder * 10 + Number(digit)) % 97;
  }
  return remainder === 1;
}

export function validateInvoice(invoice: InvoiceData): ValidatedInvoice {
  const recipientName = invoice.paymentRecipientName?.trim();
  const exactAmount = invoice.amount ? exactJsonNumber(invoice.amount.trim()) : null;
  const currency = invoice.currency?.trim();
  const reference = invoice.paymentReference?.trim();
  if (!recipientName || !exactAmount || !currency || !reference) {
    throw new InvoicePaymentDataError(
      'Invoice must contain paymentRecipientName, a positive exact decimal amount, currency, and paymentReference',
    );
  }
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new InvoicePaymentDataError(
      'Invoice currency must be an uppercase ISO currency code',
      { invalidFields: ['currency'] },
    );
  }
  if (hasControlCharacters(reference)) {
    throw new InvoicePaymentDataError(
      'Invoice paymentReference contains unsupported control characters',
      { invalidFields: ['paymentReference'] },
    );
  }

  const iban = invoice.iban ? normalizeIdentifier(invoice.iban) : undefined;
  const bic = invoice.bicSwift ? normalizeIdentifier(invoice.bicSwift) : undefined;
  const accountNumber = invoice.accountNumber ? normalizeIdentifier(invoice.accountNumber) : undefined;
  const routingCode = invoice.routingCode ? normalizeIdentifier(invoice.routingCode) : undefined;
  const bankCountry = invoice.bankCountry?.trim().toUpperCase();
  const recipientAddressCountry = invoice.paymentRecipientAddressCountry?.trim().toUpperCase();
  if (iban && !validIban(iban)) {
    throw new InvoicePaymentDataError(
      'Invoice IBAN is invalid',
      { invalidFields: ['iban'] },
    );
  }
  if (bankCountry && !/^[A-Z]{2}$/.test(bankCountry)) {
    throw new InvoicePaymentDataError(
      'Invoice bankCountry must be a two-letter ISO country code',
      { invalidFields: ['bankCountry'] },
    );
  }
  if (recipientAddressCountry && !/^[A-Z]{2}$/.test(recipientAddressCountry)) {
    throw new InvoicePaymentDataError(
      'Invoice paymentRecipientAddressCountry must be a two-letter ISO country code',
      { invalidFields: ['paymentRecipientAddressCountry'] },
    );
  }

  const country = bankCountry ?? iban?.slice(0, 2) ?? bic?.slice(4, 6);
  if (!country) {
    throw new InvoicePaymentDataError(
      'A bank country is required to discover the provider payment requirements',
      { missingFields: ['bankCountry'] },
    );
  }

  return {
    invoice,
    recipientName,
    normalizedRecipientName: normalizeName(recipientName),
    recipientFirstName: invoice.paymentRecipientFirstName?.trim(),
    recipientLastName: invoice.paymentRecipientLastName?.trim(),
    amountText: exactAmount.text,
    amountNumber: exactAmount.number,
    currency,
    reference,
    iban,
    bic,
    accountNumber,
    routingCode,
    country,
    recipientEmail: invoice.paymentRecipientEmail?.trim().toLowerCase(),
    recipientAccountType: invoice.paymentRecipientAccountType?.trim().toUpperCase(),
    recipientAddressLine1: invoice.paymentRecipientAddressLine1?.trim(),
    recipientAddressCity: invoice.paymentRecipientAddressCity?.trim(),
    recipientAddressState: invoice.paymentRecipientAddressState?.trim(),
    recipientAddressPostCode: invoice.paymentRecipientAddressPostCode?.trim(),
    recipientAddressCountry,
  };
}

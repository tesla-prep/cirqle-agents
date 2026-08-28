import type {
  PaymentRecipientType,
  ProviderFieldValues,
} from '../../payment-draft-domain.js';
import type { ValidatedInvoice } from '../shared/invoice-payment-data.js';
import type { WiseRecord } from './client.js';
import { WiseDraftError } from './errors.js';

const UNSAFE_PROVIDER_PATH_PARTS = new Set([
  '__proto__',
  'prototype',
  'constructor',
]);

function record(value: unknown): WiseRecord {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as WiseRecord
    : {};
}

function text(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const normalized = String(value).trim();
  return normalized || undefined;
}

function providerPath(key: string): string[] {
  const parts = key.replace(/^details\./, '').split('.');
  if (
    key.length > 200
    || parts.some(part => !part || UNSAFE_PROVIDER_PATH_PARTS.has(part))
  ) {
    throw new WiseDraftError(
      'wise_provider_error',
      'Wise returned an unsafe dynamic requirement path',
    );
  }
  return parts;
}

function requirementFields(value: unknown): WiseRecord[] {
  if (Array.isArray(value)) return value.flatMap(requirementFields);
  if (!value || typeof value !== 'object') return [];
  const row = record(value);
  if (text(row.key)) return [row];
  const nested = [row.fields, row.group].flatMap(requirementFields);
  return nested.length > 0 ? nested : text(row.name) ? [row] : [];
}

function providerFieldEntry(
  key: string,
  providerFields: ProviderFieldValues,
): { name: string; value: string } | undefined {
  const unprefixed = key.replace(/^details\./, '');
  const aliases = [...new Set([
    key,
    unprefixed,
    `details.${unprefixed}`,
  ])];
  const name = aliases.find(alias => providerFields[alias] !== undefined);
  return name ? { name, value: providerFields[name]! } : undefined;
}

function providerFieldValue(
  key: string,
  invoice: ValidatedInvoice,
  recipientType: PaymentRecipientType,
  providerFields: ProviderFieldValues,
): string | boolean | undefined {
  const normalized = key.replace(/^details\./, '').toLowerCase();
  if (normalized === 'accountholdername' || normalized === 'name') {
    return invoice.recipientName;
  }
  if (normalized === 'legaltype') {
    return recipientType === 'business' ? 'BUSINESS' : 'PRIVATE';
  }
  if (normalized === 'currency') return invoice.currency;
  if (normalized === 'country') return invoice.country;
  if (normalized === 'iban') return invoice.iban;
  if (normalized === 'bic' || normalized === 'swift' || normalized === 'swiftcode') {
    return invoice.bic;
  }
  if (normalized === 'accountnumber') return invoice.accountNumber;
  if (['abartn', 'routingnumber', 'routingcode', 'sortcode'].includes(normalized)) {
    return invoice.routingCode;
  }
  if (normalized === 'accounttype') return invoice.recipientAccountType;
  if (normalized === 'email') return invoice.recipientEmail;
  if (normalized === 'address.firstline') return invoice.recipientAddressLine1;
  if (normalized === 'address.city') return invoice.recipientAddressCity;
  if (normalized === 'address.state') return invoice.recipientAddressState;
  if (normalized === 'address.postcode') return invoice.recipientAddressPostCode;
  if (normalized === 'address.country') return invoice.recipientAddressCountry;
  if (normalized === 'ownedbycustomer') return false;
  return providerFieldEntry(key, providerFields)?.value;
}

function allowedValues(field: WiseRecord): string[] {
  if (!Array.isArray(field.valuesAllowed)) return [];
  return field.valuesAllowed
    .map(value => text(record(value).key))
    .filter((value): value is string => Boolean(value));
}

function setRecipientField(
  body: WiseRecord,
  key: string,
  value: string | boolean,
): void {
  const parts = providerPath(key);
  const path = parts.join('.');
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
  let target = body.details as WiseRecord;
  for (const part of parts.slice(0, -1)) {
    const nested = record(target[part]);
    target[part] = nested;
    target = nested;
  }
  target[parts.at(-1)!] = value;
}

export interface PreparedRecipientRequest {
  type: string;
  body: WiseRecord;
  missing: string[];
  invalid: string[];
  availableOptions: Record<string, string[]>;
  recognizedProviderFields: Set<string>;
  refreshValues: string[];
}

function selectRecipientCandidate(
  candidates: PreparedRecipientRequest[],
  paymentRail: string | null | undefined,
): PreparedRecipientRequest {
  const options = [...new Set(candidates.map(candidate => candidate.type))];
  if (candidates.length === 0) {
    throw new WiseDraftError(
      'wise_provider_error',
      'Wise returned no recipient types for the current corridor',
    );
  }
  if (paymentRail) {
    const selected = candidates.find(
      candidate => candidate.type.toLowerCase() === paymentRail.toLowerCase(),
    );
    if (selected) return selected;
    throw new WiseDraftError(
      'wise_recipient_details_required',
      'The selected Wise payment rail is not available for this recipient',
      {
        invalidFields: ['paymentRail'],
        availableOptions: { paymentRail: options },
      },
    );
  }
  if (candidates.length === 1) return candidates[0]!;
  throw new WiseDraftError(
    'wise_recipient_details_required',
    'Wise requires an explicit payment rail for this recipient',
    {
      missingFields: ['paymentRail'],
      availableOptions: { paymentRail: options },
    },
  );
}

export function prepareRecipientRequest(
  requirements: WiseRecord[],
  profileId: string,
  invoice: ValidatedInvoice,
  recipientType: PaymentRecipientType,
  providerFields: ProviderFieldValues,
  paymentRail: string | null | undefined,
): PreparedRecipientRequest {
  const candidates: PreparedRecipientRequest[] = [];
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
      details: {},
    };
    const missing: string[] = [];
    const invalid: string[] = [];
    const availableOptions: Record<string, string[]> = {};
    const recognizedProviderFields = new Set<string>();
    const refreshValues: string[] = [];
    for (const field of fields) {
      const key = text(field.key) ?? text(field.name);
      if (!key) continue;
      providerPath(key);
      const provided = providerFieldEntry(key, providerFields);
      if (provided) recognizedProviderFields.add(provided.name);
      let value = providerFieldValue(key, invoice, recipientType, providerFields);
      const options = allowedValues(field);
      if (value === undefined) {
        if (field.required === true) {
          missing.push(key);
          if (options.length > 0 && options.length <= 20) {
            availableOptions[key] = options;
          }
        }
        continue;
      }
      if (typeof value === 'string' && options.length > 0) {
        const normalizedValue = value.toLowerCase();
        const canonical = options.find(
          option => option.toLowerCase() === normalizedValue,
        );
        if (!canonical) {
          invalid.push(key);
          if (options.length <= 20) availableOptions[key] = options;
          continue;
        }
        value = canonical;
      }
      setRecipientField(body, key, value);
      if (field.refreshRequirementsOnChange === true) {
        refreshValues.push(`${key}=${String(value)}`);
      }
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
      recognizedProviderFields,
      refreshValues,
    });
  }
  return selectRecipientCandidate(candidates, paymentRail);
}

export function requireCompleteRecipient(
  prepared: PreparedRecipientRequest,
): WiseRecord {
  if (prepared.missing.length > 0 || prepared.invalid.length > 0) {
    throw new WiseDraftError(
      'wise_recipient_details_required',
      'Current Wise recipient requirements need more validated invoice data',
      {
        missingFields: prepared.missing.slice(0, 10),
        invalidFields: prepared.invalid.slice(0, 10),
        availableOptions: prepared.availableOptions,
      },
    );
  }
  return prepared.body;
}

export function buildRecipientRequest(
  requirements: WiseRecord[],
  profileId: string,
  invoice: ValidatedInvoice,
  recipientType: PaymentRecipientType,
  providerFields: ProviderFieldValues = {},
  paymentRail?: string | null,
): WiseRecord {
  return requireCompleteRecipient(prepareRecipientRequest(
    requirements,
    profileId,
    invoice,
    recipientType,
    providerFields,
    paymentRail,
  ));
}

export interface PreparedTransferDetails {
  details: WiseRecord;
  missing: string[];
  invalid: string[];
  availableOptions: Record<string, string[]>;
  recognizedProviderFields: Set<string>;
  refreshValues: string[];
}

function setNestedField(target: WiseRecord, key: string, value: string): void {
  const parts = providerPath(key);
  let parent = target;
  for (const part of parts.slice(0, -1)) {
    const nested = record(parent[part]);
    parent[part] = nested;
    parent = nested;
  }
  parent[parts.at(-1)!] = value;
}

export function prepareTransferDetails(
  requirements: WiseRecord[],
  reference: string,
  providerFields: ProviderFieldValues,
): PreparedTransferDetails {
  const details: WiseRecord = { reference };
  const missing: string[] = [];
  const invalid: string[] = [];
  const availableOptions: Record<string, string[]> = {};
  const recognizedProviderFields = new Set<string>();
  const refreshValues: string[] = [];
  for (const field of requirementFields(requirements)) {
    const key = text(field.key) ?? text(field.name);
    if (!key) continue;
    providerPath(key);
    const unprefixedKey = key.replace(/^details\./, '');
    const isReference = unprefixedKey.toLowerCase() === 'reference';
    const provided = providerFieldEntry(key, providerFields);
    let value = isReference
      ? reference
      : provided?.value;
    if (provided) recognizedProviderFields.add(provided.name);
    const options = allowedValues(field);
    if (value === undefined) {
      if (field.required === true) {
        missing.push(key);
        if (options.length > 0 && options.length <= 20) {
          availableOptions[key] = options;
        }
      }
      continue;
    }
    if (options.length > 0) {
      const suppliedValue = value;
      const canonical = options.find(
        option => option.toLowerCase() === suppliedValue.toLowerCase(),
      );
      if (!canonical) {
        invalid.push(key);
        if (options.length <= 20) availableOptions[key] = options;
        continue;
      }
      value = canonical;
    }
    setNestedField(details, key, value);
    if (field.refreshRequirementsOnChange === true) {
      refreshValues.push(`${key}=${value}`);
    }
  }
  return {
    details,
    missing: [...new Set(missing)],
    invalid: [...new Set(invalid)],
    availableOptions,
    recognizedProviderFields,
    refreshValues,
  };
}

export function requireCompleteTransferDetails(
  prepared: PreparedTransferDetails,
): WiseRecord {
  if (prepared.missing.length > 0 || prepared.invalid.length > 0) {
    throw new WiseDraftError(
      'wise_transfer_details_required',
      'Current Wise transfer requirements need more payment data',
      {
        missingFields: prepared.missing.slice(0, 10),
        invalidFields: prepared.invalid.slice(0, 10),
        availableOptions: prepared.availableOptions,
      },
    );
  }
  return prepared.details;
}

export function buildTransferDetails(
  requirements: WiseRecord[],
  reference: string,
  providerFields: ProviderFieldValues = {},
): WiseRecord {
  return requireCompleteTransferDetails(
    prepareTransferDetails(requirements, reference, providerFields),
  );
}

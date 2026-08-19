import type { CustomerRecordLookup } from "./contracts.js";

type MatchedCustomerRecord = Extract<CustomerRecordLookup, { outcome: "matched" }>;

function normalizedIdentity(value: string): string {
  const trimmed = value.trim().toLowerCase();
  return trimmed.includes("@") ? trimmed : trimmed.replace(/[^0-9]/g, "");
}

/** The identifiers a customer could quote back to prove the record is theirs. */
export function customerIdentifiers(record: MatchedCustomerRecord): string[] {
  return [record.record.profile.email, record.record.profile.phone]
    .filter((value): value is string => typeof value === "string")
    .map(normalizedIdentity)
    .filter(value => value.length >= 7);
}

export function identityFromText(text: string): {
  email: string | null;
  phone: string | null;
} {
  const email = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0] ?? null;
  const phoneCandidate = text.match(/\+?[0-9][0-9\s().-]{6,20}/)?.[0] ?? null;
  const phoneDigits = phoneCandidate?.replace(/[^0-9]/g, "") ?? "";
  return {
    email: email?.toLowerCase() ?? null,
    phone: phoneDigits.length >= 7 ? phoneDigits : null,
  };
}

export function matchesRecordIdentity(
  text: string,
  record: MatchedCustomerRecord,
): boolean {
  const expected = customerIdentifiers(record);
  const candidates = identityFromText(text);
  return [candidates.email, candidates.phone]
    .filter((value): value is string => value != null)
    .some(value => expected.includes(normalizedIdentity(value)));
}

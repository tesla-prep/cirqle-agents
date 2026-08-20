import {
  PAYMENT_LINK_FIELDS,
  type CurrencyExponents,
  type PaymentLinkDraft,
  type PaymentLinkField,
  type PaymentLinkInterpretation,
  type PaymentLinkResolution,
} from "./domain.js";
import { parseAmountToMinorUnits, type AmountParseResult } from "./money.js";

type UnresolvedReason = "missing" | "ambiguous" | "invalid";
type UnresolvedField = {
  field: PaymentLinkField;
  reason: UnresolvedReason;
};

const CURRENCY_ALIASES: Readonly<Record<string, readonly string[]>> = {
  EUR: ["eur", "euro", "euros", "€"],
  USD: ["usd", "us dollar", "us dollars", "us$"],
  GBP: [
    "gbp",
    "pound sterling",
    "pounds sterling",
    "british pound",
    "british pounds",
    "£",
  ],
  CHF: ["chf", "swiss franc", "swiss francs"],
};

const MAX_PRODUCT_CHARACTERS = 200;

function containsEvidence(message: string, evidence: string): boolean {
  return message.normalize("NFKC").includes(evidence.normalize("NFKC"));
}

function normaliseProduct(evidence: string): string | undefined {
  const value = evidence.replace(/\s+/g, " ").trim();
  return value.length > 0 && value.length <= MAX_PRODUCT_CHARACTERS
    ? value
    : undefined;
}

function isOnlyConfiguredCurrency(
  currencies: CurrencyExponents,
  currency: string,
): boolean {
  const configuredCurrencies = Object.keys(currencies);
  return (
    configuredCurrencies.length === 1 &&
    configuredCurrencies[0] === currency
  );
}

function hasAdjacentSymbol(
  message: string,
  evidence: string,
  symbol: string,
): boolean {
  const source = message.normalize("NFKC");
  const target = evidence.normalize("NFKC");
  let offset = 0;
  while (offset < source.length) {
    const index = source.indexOf(target, offset);
    if (index === -1) return false;
    const before = source.slice(0, index).trimEnd();
    const after = source.slice(index + target.length).trimStart();
    if (before.endsWith(symbol) || after.startsWith(symbol)) return true;
    offset = index + target.length;
  }
  return false;
}

function currencyEvidenceMatches(
  evidence: string,
  currency: string,
  currencies: CurrencyExponents,
): boolean {
  const value = evidence.trim().toLocaleLowerCase("en-US");
  if (value === "$") {
    return (
      currency === "USD" && isOnlyConfiguredCurrency(currencies, "USD")
    );
  }
  if (value === currency.toLocaleLowerCase("en-US")) return true;
  return CURRENCY_ALIASES[currency]?.includes(value) ?? false;
}

function joinFields(fields: readonly PaymentLinkField[]): string {
  if (fields.length === 1) return fields[0] ?? "details";
  return `${fields.slice(0, -1).join(", ")} and ${fields.at(-1)}`;
}

function clarificationMessage(unresolved: readonly UnresolvedField[]): string {
  const clarify = PAYMENT_LINK_FIELDS.filter(field =>
    unresolved.some(
      item => item.field === field && item.reason !== "missing",
    ),
  );
  const provide = PAYMENT_LINK_FIELDS.filter(field =>
    unresolved.some(item => item.field === field && item.reason === "missing"),
  );
  const requests = [
    ...(clarify.length > 0 ? [`clarify the ${joinFields(clarify)}`] : []),
    ...(provide.length > 0 ? [`provide the ${joinFields(provide)}`] : []),
  ];
  return `Please ${requests.join(" and ")}. I won't create a payment link until the product, amount, and currency are explicit.`;
}

function recordIssue(
  issues: Map<PaymentLinkField, UnresolvedReason>,
  field: PaymentLinkField,
  reason: UnresolvedReason,
): void {
  issues.set(field, reason);
}

export function resolvePaymentLinkTurn(input: {
  currentMessage: string;
  messageId: number;
  interpretation: PaymentLinkInterpretation;
  currencies: CurrencyExponents;
  decimalSeparator?: "." | ",";
  draft?: PaymentLinkDraft;
}): PaymentLinkResolution {
  const draft: PaymentLinkDraft = input.draft
    ? {
        ...input.draft,
        sourceMessageIds: [...input.draft.sourceMessageIds],
      }
    : {
        firstMessageId: input.messageId,
        sourceMessageIds: [],
      };
  if (!draft.sourceMessageIds.includes(input.messageId)) {
    draft.sourceMessageIds.push(input.messageId);
  }
  const issues = new Map<PaymentLinkField, UnresolvedReason>();

  for (const field of input.interpretation.ambiguousFields) {
    recordIssue(issues, field, "ambiguous");
    if (field === "product") delete draft.product;
    if (field === "amount") delete draft.amountEvidence;
    if (field === "currency") delete draft.currency;
  }

  const productEvidence = input.interpretation.productEvidence;
  if (productEvidence !== null) {
    const product = normaliseProduct(productEvidence);
    if (!containsEvidence(input.currentMessage, productEvidence) || !product) {
      delete draft.product;
      recordIssue(issues, "product", "invalid");
    } else {
      draft.product = product;
      issues.delete("product");
    }
  }

  const amountEvidence = input.interpretation.amountEvidence;
  if (amountEvidence !== null) {
    if (!containsEvidence(input.currentMessage, amountEvidence)) {
      delete draft.amountEvidence;
      recordIssue(issues, "amount", "invalid");
    } else {
      draft.amountEvidence = amountEvidence.trim();
      issues.delete("amount");
    }
  }

  let currencyEvidence = input.interpretation.currencyEvidence;
  let currency = input.interpretation.currency;
  if (
    isOnlyConfiguredCurrency(input.currencies, "USD") &&
    amountEvidence !== null &&
    hasAdjacentSymbol(input.currentMessage, amountEvidence, "$") &&
    (currencyEvidence === null || currencyEvidence.trim() === "$") &&
    (currency === null || currency === "USD")
  ) {
    currencyEvidence = "$";
    currency = "USD";
  }
  if (currencyEvidence !== null && currency !== null) {
    if (
      !containsEvidence(input.currentMessage, currencyEvidence) ||
      input.currencies[currency] === undefined ||
      !currencyEvidenceMatches(currencyEvidence, currency, input.currencies)
    ) {
      delete draft.currency;
      recordIssue(issues, "currency", "invalid");
    } else {
      draft.currency = currency;
      issues.delete("currency");
    }
  }

  for (const field of PAYMENT_LINK_FIELDS) {
    const missing =
      (field === "product" && draft.product === undefined) ||
      (field === "amount" && draft.amountEvidence === undefined) ||
      (field === "currency" && draft.currency === undefined);
    if (missing && !issues.has(field)) recordIssue(issues, field, "missing");
  }

  let parsedAmount: AmountParseResult | undefined;
  if (draft.amountEvidence !== undefined && draft.currency !== undefined) {
    const exponent = input.currencies[draft.currency];
    if (exponent === undefined) {
      recordIssue(issues, "currency", "invalid");
    } else {
      parsedAmount = parseAmountToMinorUnits(
        draft.amountEvidence,
        exponent,
        input.decimalSeparator,
      );
      if (parsedAmount.kind !== "valid") {
        recordIssue(
          issues,
          "amount",
          parsedAmount.kind === "ambiguous" ? "ambiguous" : "invalid",
        );
      }
    }
  }

  if (
    issues.size > 0 ||
    draft.product === undefined ||
    draft.currency === undefined ||
    parsedAmount?.kind !== "valid"
  ) {
    const unresolved = PAYMENT_LINK_FIELDS.flatMap(field => {
      const reason = issues.get(field);
      return reason ? [{ field, reason }] : [];
    });
    return {
      kind: "clarification",
      draft,
      message: clarificationMessage(unresolved),
    };
  }

  return {
    kind: "complete",
    draft,
    details: {
      product: draft.product,
      amountDecimal: parsedAmount.amountDecimal,
      amountMinor: parsedAmount.amountMinor,
      currency: draft.currency,
    },
  };
}

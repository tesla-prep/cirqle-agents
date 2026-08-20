const MAX_AMOUNT_MINOR = 99_999_999;

export type AmountParseResult =
  | { kind: "valid"; amountDecimal: string; amountMinor: number }
  | { kind: "ambiguous" }
  | { kind: "invalid" };

export function parseAmountToMinorUnits(
  evidence: string,
  exponent: number,
  decimalSeparator?: "." | ",",
): AmountParseResult {
  const compact = evidence
    .trim()
    .replace(/[\s\u00a0']/g, "");
  if (!/^\d+(?:[.,]\d+)*$/.test(compact)) return { kind: "invalid" };
  if (compact.includes(".") && compact.includes(",")) {
    return { kind: "ambiguous" };
  }

  const separator = compact.includes(".")
    ? "."
    : compact.includes(",")
      ? ","
      : undefined;
  let whole = compact;
  let fraction = "";
  if (separator) {
    const groups = compact.split(separator);
    if (groups.length > 2) {
      const [first, ...rest] = groups;
      if (
        !first ||
        first.length > 3 ||
        rest.some(group => group.length !== 3)
      ) {
        return { kind: "invalid" };
      }
      whole = groups.join("");
    } else {
      whole = groups[0] ?? "";
      fraction = groups[1] ?? "";
      if (
        fraction.length === 3 &&
        (exponent !== 3 || separator !== decimalSeparator)
      ) {
        return { kind: "ambiguous" };
      }
    }
  }

  fraction = fraction.replace(/0+$/, "");
  if (fraction.length > exponent) return { kind: "invalid" };
  const minorText = `${whole}${fraction.padEnd(exponent, "0")}`
    .replace(/^0+(?=\d)/, "");
  const minor = BigInt(minorText || "0");
  if (minor <= 0n || minor > BigInt(MAX_AMOUNT_MINOR)) {
    return { kind: "invalid" };
  }
  const amountMinor = Number(minor);
  if (exponent === 0) {
    return { kind: "valid", amountDecimal: String(amountMinor), amountMinor };
  }
  const padded = String(amountMinor).padStart(exponent + 1, "0");
  return {
    kind: "valid",
    amountDecimal: `${padded.slice(0, -exponent)}.${padded.slice(-exponent)}`,
    amountMinor,
  };
}

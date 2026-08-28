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

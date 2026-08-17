import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { request as httpsRequest } from "node:https";

const SUPPORTED_MEDIA_TYPES = new Set([
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
]);

export interface LinkedInvoice {
  url: string;
  mediaType: string;
  bytes: Buffer;
}

class LinkedInvoiceError extends Error {
  constructor() {
    super("Linked invoice could not be retrieved safely.");
    this.name = "LinkedInvoiceError";
  }
}

function isPrivateIpv4(address: string): boolean {
  const parts = address.split(".").map(Number);
  const [a = -1, b = -1] = parts;
  return parts.length !== 4
    || a === 0
    || a === 10
    || a === 127
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 192 && (b === 0 || b === 2))
    || (a === 192 && b === 88 && parts[2] === 99)
    || (a === 198 && (b === 18 || b === 19))
    || (a === 198 && b === 51 && parts[2] === 100)
    || (a === 203 && b === 0 && parts[2] === 113)
    || a >= 224;
}

function isPrivateAddress(address: string): boolean {
  if (isIP(address) === 4) return isPrivateIpv4(address);
  if (isIP(address) !== 6) return true;
  const normalized = address.toLowerCase();
  if (normalized.startsWith("::ffff:")) {
    return isPrivateIpv4(normalized.slice("::ffff:".length));
  }
  const hextets = normalized.split(":");
  const secondHextet = Number.parseInt(hextets[1] ?? "", 16);
  return normalized.startsWith("::")
    || normalized.startsWith("fc")
    || normalized.startsWith("fd")
    || /^fe[89abcdef]/.test(normalized)
    || normalized.startsWith("ff")
    || normalized.startsWith("64:ff9b:")
    || normalized.startsWith("100:")
    || (hextets[0] === "2001" && Number.isFinite(secondHextet) && secondHextet <= 0x01ff)
    || normalized.startsWith("2001:db8:")
    || normalized.startsWith("2002:")
    || normalized.startsWith("3fff:")
    || normalized.startsWith("5f00:");
}

function validateUrl(value: string): URL {
  const url = new URL(value);
  if (
    url.protocol !== "https:"
    || (url.port !== "" && url.port !== "443")
    || url.username !== ""
    || url.password !== ""
  ) throw new LinkedInvoiceError();
  return url;
}

async function resolvePublicAddress(hostname: string): Promise<{
  address: string;
  family: 4 | 6;
}> {
  if (isIP(hostname)) {
    if (isPrivateAddress(hostname)) throw new LinkedInvoiceError();
    return { address: hostname, family: isIP(hostname) as 4 | 6 };
  }
  const addresses = await lookup(hostname, { all: true, verbatim: true });
  if (addresses.length === 0 || addresses.some(item => isPrivateAddress(item.address))) {
    throw new LinkedInvoiceError();
  }
  const selected = addresses[0];
  if (!selected || (selected.family !== 4 && selected.family !== 6)) {
    throw new LinkedInvoiceError();
  }
  return { address: selected.address, family: selected.family };
}

async function pinnedGet(
  url: URL,
  maxBytes: number,
  timeoutMs: number,
): Promise<{ status: number; location?: string; mediaType?: string; bytes: Buffer }> {
  const resolved = await resolvePublicAddress(url.hostname);
  return await new Promise((resolve, reject) => {
    const signal = AbortSignal.timeout(timeoutMs);
    const request = httpsRequest(url, {
      method: "GET",
      headers: {
        accept: "application/pdf,image/jpeg,image/png,image/webp",
        "user-agent": "CIRQLE-Jeff-Invoice-Fetch/1",
      },
      signal,
      servername: url.hostname,
      lookup: (_hostname, _options, callback) => {
        callback(null, resolved.address, resolved.family);
      },
    }, response => {
      const status = response.statusCode ?? 0;
      const location = response.headers.location;
      if (status >= 300 && status < 400) {
        response.resume();
        resolve({ status, ...(location ? { location } : {}), bytes: Buffer.alloc(0) });
        return;
      }
      const mediaType = response.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
      const declaredLength = Number(response.headers["content-length"]);
      if (
        status !== 200
        || !mediaType
        || !SUPPORTED_MEDIA_TYPES.has(mediaType)
        || (Number.isFinite(declaredLength) && declaredLength > maxBytes)
      ) {
        response.resume();
        reject(new LinkedInvoiceError());
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) response.destroy(new LinkedInvoiceError());
        else chunks.push(chunk);
      });
      response.once("end", () => {
        if (size === 0) reject(new LinkedInvoiceError());
        else resolve({ status, mediaType, bytes: Buffer.concat(chunks) });
      });
      response.once("error", reject);
    });
    request.once("error", reject);
    request.end();
  });
}

export function firstHttpsLink(text: string): string | undefined {
  const candidates = text.match(/https:\/\/[^\s<>"']+/gi) ?? [];
  for (const candidate of candidates.slice(0, 10)) {
    try {
      return validateUrl(candidate.replace(/[),.;!?]+$/, "")).toString();
    } catch {
      // Continue to the next bounded candidate.
    }
  }
  return undefined;
}

export async function fetchLinkedInvoice(input: {
  url: string;
  maxBytes: number;
  timeoutMs: number;
  maxRedirects?: number;
}): Promise<LinkedInvoice> {
  let current = validateUrl(input.url);
  const visited = new Set<string>();
  for (let redirect = 0; redirect <= (input.maxRedirects ?? 3); redirect += 1) {
    if (visited.has(current.toString())) throw new LinkedInvoiceError();
    visited.add(current.toString());
    const response = await pinnedGet(current, input.maxBytes, input.timeoutMs);
    if (response.status === 200 && response.mediaType) {
      return { url: current.toString(), mediaType: response.mediaType, bytes: response.bytes };
    }
    if (!response.location || redirect === (input.maxRedirects ?? 3)) {
      throw new LinkedInvoiceError();
    }
    current = validateUrl(new URL(response.location, current).toString());
  }
  throw new LinkedInvoiceError();
}

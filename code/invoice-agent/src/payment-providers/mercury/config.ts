import { lstat, readFile } from 'node:fs/promises';

import { MercuryClientError } from './client.js';

export interface MercuryDraftConfig {
  apiBaseUrl: string;
  tokenPath: string;
  credentialOwner: string;
  sourceAccounts: ReadonlyMap<string, readonly string[]>;
  timeoutMs: number;
  requestsPerSecond: number;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new MercuryClientError('auth', `Missing required Mercury configuration: ${name}`);
  return value;
}

function positiveNumber(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new MercuryClientError('auth', `Invalid Mercury configuration: ${name}`);
  }
  return value;
}

function sourceAccounts(value: string): ReadonlyMap<string, readonly string[]> {
  const result = new Map<string, string[]>();
  for (const item of value.split(',').map(part => part.trim()).filter(Boolean)) {
    const separator = item.indexOf(':');
    const currency = item.slice(0, separator).trim().toUpperCase();
    const accountId = item.slice(separator + 1).trim();
    if (separator < 1 || !/^[A-Z]{3}$/.test(currency) || !accountId) {
      throw new MercuryClientError(
        'auth',
        'INVOICE_MERCURY_SOURCE_ACCOUNTS must contain comma-separated CURRENCY:accountId entries',
      );
    }
    result.set(currency, [...(result.get(currency) ?? []), accountId]);
  }
  if (result.size === 0) {
    throw new MercuryClientError('auth', 'INVOICE_MERCURY_SOURCE_ACCOUNTS must not be empty');
  }
  return result;
}

export function loadMercuryDraftConfig(env: NodeJS.ProcessEnv = process.env): MercuryDraftConfig {
  if (env.INVOICE_MERCURY_DRAFTS_ENABLED !== 'true') {
    throw new MercuryClientError('auth', 'Mercury payment drafts are disabled');
  }
  return {
    apiBaseUrl: (env.INVOICE_MERCURY_API_BASE_URL ?? 'https://api.mercury.com/api/v1').replace(/\/+$/, ''),
    tokenPath: required(env, 'INVOICE_MERCURY_TOKEN_PATH'),
    credentialOwner: required(env, 'INVOICE_MERCURY_CREDENTIAL_OWNER'),
    sourceAccounts: sourceAccounts(required(env, 'INVOICE_MERCURY_SOURCE_ACCOUNTS')),
    timeoutMs: Math.min(positiveNumber(env, 'INVOICE_MERCURY_TIMEOUT_MS', 15_000), 120_000),
    requestsPerSecond: Math.min(positiveNumber(env, 'INVOICE_MERCURY_REQUESTS_PER_SECOND', 1), 100),
  };
}

export async function readMercuryToken(path: string): Promise<string> {
  let stat;
  try {
    stat = await lstat(path);
  } catch {
    throw new MercuryClientError('auth', 'Mercury credential file is unavailable');
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new MercuryClientError('auth', 'Mercury credential path must be a regular file');
  }
  const token = (await readFile(path, 'utf8')).trim();
  if (!token) throw new MercuryClientError('auth', 'Mercury credential file is empty');
  return token;
}

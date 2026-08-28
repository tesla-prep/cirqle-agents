import { lstat, readFile } from 'node:fs/promises';

import { WiseClientError } from './client.js';

export interface WiseDraftConfig {
  apiBaseUrl: string;
  tokenPath: string;
  privateKeyPath: string;
  credentialOwner: string;
  profileId: string;
  sourceBalances: ReadonlyMap<string, readonly string[]>;
  corridors: ReadonlySet<string>;
  maxFeePercent: number;
  timeoutMs: number;
  requestsPerSecond: number;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new WiseClientError('auth', `Missing required Wise configuration: ${name}`);
  return value;
}

function positiveNumber(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new WiseClientError('auth', `Invalid Wise configuration: ${name}`);
  }
  return value;
}

function currencyMap(value: string, name: string): ReadonlyMap<string, readonly string[]> {
  const result = new Map<string, string[]>();
  for (const item of value.split(',').map(part => part.trim()).filter(Boolean)) {
    const separator = item.indexOf(':');
    const currency = item.slice(0, separator).trim().toUpperCase();
    const resourceId = item.slice(separator + 1).trim();
    if (separator < 1 || !/^[A-Z]{3}$/.test(currency) || !resourceId) {
      throw new WiseClientError('auth', `${name} must contain comma-separated CURRENCY:resourceId entries`);
    }
    result.set(currency, [...(result.get(currency) ?? []), resourceId]);
  }
  if (result.size === 0) throw new WiseClientError('auth', `${name} must not be empty`);
  return result;
}

function corridors(value: string): ReadonlySet<string> {
  const result = new Set<string>();
  for (const item of value.split(',').map(part => part.trim().toUpperCase()).filter(Boolean)) {
    if (!/^[A-Z]{3}:[A-Z]{3}$/.test(item)) {
      throw new WiseClientError('auth', 'INVOICE_WISE_CORRIDORS must contain comma-separated SOURCE:TARGET entries');
    }
    result.add(item);
  }
  if (result.size === 0) throw new WiseClientError('auth', 'INVOICE_WISE_CORRIDORS must not be empty');
  return result;
}

export function loadWiseDraftConfig(env: NodeJS.ProcessEnv = process.env): WiseDraftConfig {
  if (env.INVOICE_WISE_DRAFTS_ENABLED !== 'true') {
    throw new WiseClientError('auth', 'Wise payment drafts are disabled');
  }
  return {
    apiBaseUrl: (env.INVOICE_WISE_API_BASE_URL ?? 'https://api.wise.com').replace(/\/+$/, ''),
    tokenPath: required(env, 'INVOICE_WISE_TOKEN_PATH'),
    privateKeyPath: required(env, 'INVOICE_WISE_PRIVATE_KEY_PATH'),
    credentialOwner: required(env, 'INVOICE_WISE_CREDENTIAL_OWNER'),
    profileId: required(env, 'INVOICE_WISE_PROFILE_ID'),
    sourceBalances: currencyMap(required(env, 'INVOICE_WISE_SOURCE_BALANCES'), 'INVOICE_WISE_SOURCE_BALANCES'),
    corridors: corridors(required(env, 'INVOICE_WISE_CORRIDORS')),
    maxFeePercent: Math.min(positiveNumber(env, 'INVOICE_WISE_MAX_FEE_PERCENT', 5), 100),
    timeoutMs: Math.min(positiveNumber(env, 'INVOICE_WISE_TIMEOUT_MS', 15_000), 120_000),
    requestsPerSecond: Math.min(positiveNumber(env, 'INVOICE_WISE_REQUESTS_PER_SECOND', 1), 100),
  };
}

async function assertSecretFile(path: string, label: string): Promise<void> {
  let stat;
  try {
    stat = await lstat(path);
  } catch {
    throw new WiseClientError('auth', `${label} credential file is unavailable`);
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new WiseClientError('auth', `${label} credential path must be a regular file`);
  }
}

export async function validateWiseCredentialFiles(config: WiseDraftConfig): Promise<void> {
  await Promise.all([
    assertSecretFile(config.tokenPath, 'Wise token'),
    assertSecretFile(config.privateKeyPath, 'Wise private key'),
  ]);
}

export async function readWiseToken(path: string): Promise<string> {
  const token = (await readFile(path, 'utf8')).trim();
  if (!token) throw new WiseClientError('auth', 'Wise token file is empty');
  return token;
}

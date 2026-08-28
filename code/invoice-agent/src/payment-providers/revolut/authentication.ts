import { createSign, randomUUID } from 'node:crypto';
import { chmod, lstat, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { RevolutClientError } from './client-error.js';
import { asRecord, stringValue } from './provider-json.js';

export interface RevolutDraftConfig {
  clientId: string;
  issuer: string;
  privateKeyPath: string;
  refreshTokenPath: string;
  apiBaseUrl: string;
  tokenUrl: string;
  audience: string;
  timeoutMs: number;
  requestsPerSecond: number;
  jwtTtlSeconds: number;
}

function requiredEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new RevolutClientError('auth', `Missing required Revolut configuration: ${name}`);
  return value;
}

function positiveNumber(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new RevolutClientError('auth', `Invalid Revolut configuration: ${name}`);
  }
  return value;
}

export function loadRevolutDraftConfig(env: NodeJS.ProcessEnv = process.env): RevolutDraftConfig {
  const apiBaseUrl = (env.INVOICE_REVOLUT_API_BASE_URL ?? 'https://b2b.revolut.com/api/1.0').replace(/\/+$/, '');
  return {
    clientId: requiredEnv(env, 'INVOICE_REVOLUT_CLIENT_ID'),
    issuer: requiredEnv(env, 'INVOICE_REVOLUT_ISSUER'),
    privateKeyPath: requiredEnv(env, 'INVOICE_REVOLUT_PRIVATE_KEY_PATH'),
    refreshTokenPath: requiredEnv(env, 'INVOICE_REVOLUT_REFRESH_TOKEN_PATH'),
    apiBaseUrl,
    tokenUrl: env.INVOICE_REVOLUT_TOKEN_URL ?? `${apiBaseUrl}/auth/token`,
    audience: env.INVOICE_REVOLUT_AUDIENCE ?? 'https://revolut.com',
    timeoutMs: Math.min(positiveNumber(env, 'INVOICE_REVOLUT_TIMEOUT_MS', 15_000), 120_000),
    requestsPerSecond: Math.min(positiveNumber(env, 'INVOICE_REVOLUT_REQUESTS_PER_SECOND', 1), 100),
    jwtTtlSeconds: Math.min(positiveNumber(env, 'INVOICE_REVOLUT_JWT_TTL_SECONDS', 900), 900),
  };
}

function base64Url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

async function assertRegularSecretFile(path: string): Promise<void> {
  let stat;
  try {
    stat = await lstat(path);
  } catch {
    throw new RevolutClientError('auth', 'Revolut credential file is unavailable');
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new RevolutClientError('auth', 'Revolut credential path must be a regular file');
  }
}

export async function validateRevolutCredentialFiles(
  config: RevolutDraftConfig,
): Promise<void> {
  await Promise.all([
    assertRegularSecretFile(config.privateKeyPath),
    assertRegularSecretFile(config.refreshTokenPath),
  ]);
}

export class RevolutAuthenticator {
  private accessToken: string | undefined;
  private accessTokenExpiresAt = 0;
  private refreshPromise: Promise<string> | undefined;

  constructor(
    private readonly config: RevolutDraftConfig,
    private readonly waitForRateSlot: () => Promise<void>,
  ) {}

  invalidateAccessToken(): void {
    this.accessToken = undefined;
    this.accessTokenExpiresAt = 0;
  }

  async getAccessToken(force = false): Promise<string> {
    if (!force && this.accessToken && Date.now() < this.accessTokenExpiresAt - 30_000) return this.accessToken;
    if (!this.refreshPromise) {
      this.refreshPromise = this.refreshAccessToken().finally(() => {
        this.refreshPromise = undefined;
      });
    }
    return this.refreshPromise;
  }

  private async refreshAccessToken(): Promise<string> {
    let privateKey: string;
    let refreshTokenFile: string;
    try {
      await assertRegularSecretFile(this.config.privateKeyPath);
      await assertRegularSecretFile(this.config.refreshTokenPath);
      [privateKey, refreshTokenFile] = await Promise.all([
        readFile(this.config.privateKeyPath, 'utf8'),
        readFile(this.config.refreshTokenPath, 'utf8'),
      ]);
    } catch (error) {
      if (error instanceof RevolutClientError) throw error;
      throw new RevolutClientError('auth', 'Revolut credential files are unavailable');
    }
    const refreshToken = this.parseRefreshToken(refreshTokenFile);
    let assertion: string;
    try {
      assertion = this.createClientAssertion(privateKey);
    } catch {
      throw new RevolutClientError('auth', 'Revolut client assertion could not be signed');
    }
    const form = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      client_assertion: assertion,
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);
    let response: Response;
    try {
      await this.waitForRateSlot();
      response = await fetch(this.config.tokenUrl, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
        body: form,
        signal: controller.signal,
      });
    } catch {
      throw new RevolutClientError('auth', 'Revolut authentication is unavailable', undefined, false);
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) {
      throw new RevolutClientError('auth', `Revolut authentication failed with HTTP ${response.status}`, response.status);
    }
    let tokenBody: Record<string, unknown>;
    try {
      tokenBody = asRecord(await response.json());
    } catch {
      throw new RevolutClientError('auth', 'Revolut authentication returned an invalid response');
    }
    const accessToken = stringValue(tokenBody.access_token);
    if (!accessToken) throw new RevolutClientError('auth', 'Revolut authentication returned no access token');
    const expiresIn = Math.min(Number(tokenBody.expires_in) || 300, 3600);
    const rotatedRefreshToken = stringValue(tokenBody.refresh_token);
    if (rotatedRefreshToken && rotatedRefreshToken !== refreshToken) {
      await this.persistRefreshToken(rotatedRefreshToken);
    }
    this.accessToken = accessToken;
    this.accessTokenExpiresAt = Date.now() + Math.max(30, expiresIn) * 1000;
    return accessToken;
  }

  private parseRefreshToken(file: string): string {
    const trimmed = file.trim();
    if (!trimmed) throw new RevolutClientError('auth', 'Revolut refresh token file is empty');
    if (!trimmed.startsWith('{')) return trimmed;
    try {
      const token = stringValue(asRecord(JSON.parse(trimmed)).refresh_token);
      if (token) return token;
    } catch { /* mapped below */ }
    throw new RevolutClientError('auth', 'Revolut refresh token file is invalid');
  }

  private createClientAssertion(privateKey: string): string {
    const now = Math.floor(Date.now() / 1000);
    const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const payload = base64Url(JSON.stringify({
      iss: this.config.issuer,
      sub: this.config.clientId,
      aud: this.config.audience,
      exp: now + this.config.jwtTtlSeconds,
    }));
    const signer = createSign('RSA-SHA256');
    signer.update(`${header}.${payload}`);
    signer.end();
    const signature = signer.sign(privateKey).toString('base64url');
    return `${header}.${payload}.${signature}`;
  }

  private async persistRefreshToken(token: string): Promise<void> {
    await assertRegularSecretFile(this.config.refreshTokenPath);
    const directory = dirname(this.config.refreshTokenPath);
    const tempPath = join(directory, `.${basename(this.config.refreshTokenPath)}.${randomUUID()}.tmp`);
    try {
      await writeFile(tempPath, `${token}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await chmod(tempPath, 0o600);
      await rename(tempPath, this.config.refreshTokenPath);
    } catch {
      await unlink(tempPath).catch(() => undefined);
      throw new RevolutClientError('auth', 'Failed to persist the rotated Revolut refresh token');
    }
  }
}

import { randomBytes } from "node:crypto";
import {
  chmod,
  mkdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname } from "node:path";

import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { z } from "zod";

import type { OfficialHubSpotConfiguration } from "./config.js";

const privateFileMode = 0o600;
const oauthTokensSchema = z.object({
  access_token: z.string().min(1),
  id_token: z.string().min(1).optional(),
  token_type: z.string().min(1),
  expires_in: z.coerce.number().positive().optional(),
  scope: z.string().optional(),
  refresh_token: z.string().min(1),
});
const oauthTokenResponseSchema = oauthTokensSchema.extend({
  refresh_token: z.string().min(1).optional(),
});

type AuthorizationRedirect = (authorizationUrl: URL) => void | Promise<void>;

class HubSpotAuthorizationRequiredError extends Error {
  constructor() {
    super("HubSpot user authorization is required.");
    this.name = "HubSpotAuthorizationRequiredError";
  }
}

export class HubSpotOAuthProvider implements OAuthClientProvider {
  private loadedTokens = false;
  private storedTokens: OAuthTokens | undefined;
  private storedCodeVerifier: string | undefined;
  readonly authorizationState = randomBytes(32).toString("base64url");

  constructor(
    private readonly configuration: OfficialHubSpotConfiguration,
    private readonly onAuthorizationRedirect: AuthorizationRedirect = () => {
      throw new HubSpotAuthorizationRequiredError();
    },
  ) {}

  get redirectUrl(): string {
    return this.configuration.redirectUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      redirect_uris: [this.configuration.redirectUrl],
      token_endpoint_auth_method: "client_secret_post",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      client_name: "CIRQLE CRM Agent",
    };
  }

  state(): string {
    return this.authorizationState;
  }

  clientInformation(): OAuthClientInformationMixed {
    return {
      client_id: this.configuration.clientId,
      client_secret: this.configuration.clientSecret,
    };
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    if (this.loadedTokens) return this.storedTokens;
    this.loadedTokens = true;
    try {
      const file = await stat(this.configuration.tokenFile);
      if ((file.mode & 0o077) !== 0) {
        throw new Error("HubSpot OAuth token file is not private.");
      }
      this.storedTokens = oauthTokensSchema.parse(
        JSON.parse(await readFile(this.configuration.tokenFile, "utf8")),
      );
      return this.storedTokens;
    } catch (error) {
      if (error instanceof Error && isMissingFile(error)) return undefined;
      throw error;
    }
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    const response = oauthTokenResponseSchema.parse(tokens);
    const refreshToken =
      response.refresh_token ?? (await this.tokens())?.refresh_token;
    const parsed = oauthTokensSchema.parse({
      ...response,
      refresh_token: refreshToken,
    });
    const directory = dirname(this.configuration.tokenFile);
    const temporaryFile = `${directory}/.${basename(this.configuration.tokenFile)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try {
      await writeFile(temporaryFile, JSON.stringify(parsed), {
        encoding: "utf8",
        mode: privateFileMode,
      });
      await rename(temporaryFile, this.configuration.tokenFile);
      await chmod(this.configuration.tokenFile, privateFileMode);
    } catch (error) {
      await unlink(temporaryFile).catch(() => undefined);
      throw error;
    }
    this.storedTokens = parsed;
    this.loadedTokens = true;
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    await this.onAuthorizationRedirect(authorizationUrl);
  }

  saveCodeVerifier(codeVerifier: string): void {
    this.storedCodeVerifier = codeVerifier;
  }

  codeVerifier(): string {
    if (!this.storedCodeVerifier) {
      throw new HubSpotAuthorizationRequiredError();
    }
    return this.storedCodeVerifier;
  }

  readonly addClientAuthentication = (
    _headers: Headers,
    parameters: URLSearchParams,
  ): void => {
    parameters.set("client_id", this.configuration.clientId);
    parameters.set("client_secret", this.configuration.clientSecret);
  };

  async invalidateCredentials(
    scope: "all" | "client" | "tokens" | "verifier" | "discovery",
  ): Promise<void> {
    if (scope === "all" || scope === "tokens") {
      this.storedTokens = undefined;
      this.loadedTokens = true;
      await unlink(this.configuration.tokenFile).catch(error => {
        if (!(error instanceof Error) || !isMissingFile(error)) throw error;
      });
    }
    if (scope === "all" || scope === "verifier") {
      this.storedCodeVerifier = undefined;
    }
  }
}

function isMissingFile(error: Error): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

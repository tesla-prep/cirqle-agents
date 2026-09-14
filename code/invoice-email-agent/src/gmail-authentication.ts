import { readFileSync } from "node:fs";

import { JWT, OAuth2Client } from "google-auth-library";
import { z } from "zod";

import type { GmailConfiguration } from "./config.js";

const serviceAccountSchema = z.object({
  type: z.literal("service_account"),
  client_email: z.email(),
  private_key: z.string().min(1),
  project_id: z.string().min(1),
});

export function createGmailAuthentication(configuration: GmailConfiguration): OAuth2Client {
  try {
    const auth = configuration.authentication;
    if (auth.mode === "oauth") {
      const client = new OAuth2Client(auth.clientId, auth.clientSecret);
      client.setCredentials({ refresh_token: auth.refreshToken });
      return client;
    }
    const credential = serviceAccountSchema.parse(
      JSON.parse(readFileSync(auth.serviceAccountJsonPath, "utf8")),
    );
    if (credential.client_email !== auth.serviceAccountEmail) throw new Error();
    // Gmail watch requires a topic in the authenticating application's project.
    if (configuration.intake.mode === "push"
      && !configuration.intake.topic.startsWith(`projects/${credential.project_id}/topics/`)) {
      throw new Error();
    }
    return new JWT({
      email: credential.client_email,
      key: credential.private_key,
      subject: configuration.mailboxAddress,
      scopes: [
        "https://www.googleapis.com/auth/gmail.readonly",
        `https://www.googleapis.com/auth/${auth.sendScope}`,
      ],
    });
  } catch {
    throw new Error("Gmail authentication configuration is unavailable.");
  }
}

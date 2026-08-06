import { ClientCredentialsProvider } from "@modelcontextprotocol/sdk/client/auth-extensions.js";

export function createClientCredentialsProvider(options: {
  clientId: string;
  clientSecret: string;
  clientName: string;
  scope: string;
}): ClientCredentialsProvider {
  return Object.assign(
    new ClientCredentialsProvider(options),
    {
      addClientAuthentication(
        _headers: Headers,
        parameters: URLSearchParams,
      ): void {
        parameters.set("client_id", options.clientId);
        parameters.set("client_secret", options.clientSecret);
      },
    },
  );
}

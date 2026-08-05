export class InvoiceAgentConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvoiceAgentConfigurationError";
  }
}

export function readTelegramBotToken(
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const token = environment.TELEGRAM_BOT_TOKEN?.trim();

  if (!token) {
    throw new InvoiceAgentConfigurationError(
      "Set the TELEGRAM_BOT_TOKEN environment variable before starting Invoice Agent.",
    );
  }

  return token;
}

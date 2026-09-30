import type { InvoiceData } from "../invoice-domain.js";
import {
  PaymentDraftToolError,
  type PaymentDraftErrorCode,
  type PaymentDraftProvider,
  type PaymentDraftResult,
  type PaymentRecipientType,
} from "../payment-draft-domain.js";
import { MercuryClient, MercuryClientError } from "./mercury/client.js";
import { readMercuryToken, loadMercuryDraftConfig } from "./mercury/config.js";
import {
  createMercuryInvoicePaymentDraft,
  MercuryDraftError,
} from "./mercury/workflow.js";
import {
  loadRevolutDraftConfig,
  validateRevolutCredentialFiles,
} from "./revolut/authentication.js";
import { getRevolutClient, RevolutClientError } from "./revolut/client.js";
import {
  createRevolutInvoicePaymentDraft,
  RevolutDraftError,
} from "./revolut/workflow.js";
import type {
  PaymentRail,
  ProviderFieldValues,
} from "../payment-draft-domain.js";
import type { PaymentDraftLogger } from "./shared/logger.js";
import type { PaymentDraftDatabase } from "./database.js";
import {
  applySavedRecipient,
  mercurySavedRecipients,
  revolutSavedRecipients,
  wiseSavedRecipients,
  type DraftRecipientSummary,
  type SavedPaymentRecipient,
} from "./saved-recipients.js";
import { WiseClient, WiseClientError } from "./wise/client.js";
import {
  loadWiseDraftConfig,
  readWiseToken,
  validateWiseCredentialFiles,
} from "./wise/config.js";
import {
  createWiseInvoicePaymentDraft,
  WiseDraftError,
} from "./wise/workflow.js";

export interface CreatePaymentDraftInput {
  provider: PaymentDraftProvider;
  inputRevisionId: string;
  invoice: InvoiceData;
  recipientType: PaymentRecipientType;
  paymentRail?: PaymentRail;
  providerFields?: ProviderFieldValues;
  transferReasonCode?: string;
  savedRecipientId?: string;
  confirmNewRecipient?: boolean;
  signal?: AbortSignal;
}

export interface InvoicePaymentDraft {
  draft: PaymentDraftResult;
  recipient: DraftRecipientSummary;
}

export interface InvoicePaymentDraftGateway {
  createInvoicePaymentDraft(
    input: CreatePaymentDraftInput,
  ): Promise<InvoicePaymentDraft>;
  listSavedRecipients(
    provider: PaymentDraftProvider,
    currency: string,
  ): Promise<SavedPaymentRecipient[]>;
}

export class DirectInvoicePaymentDraftGateway
implements InvoicePaymentDraftGateway {
  private readonly context: {
    engine: PaymentDraftDatabase;
    clientId: string;
    logger: PaymentDraftLogger;
  };

  constructor(database: PaymentDraftDatabase, logger: PaymentDraftLogger) {
    this.context = {
      engine: database,
      clientId: "invoice-agent",
      logger,
    };
  }

  async preflight(): Promise<void> {
    const revolut = loadRevolutDraftConfig();
    const mercury = loadMercuryDraftConfig();
    const wise = loadWiseDraftConfig();
    await Promise.all([
      validateRevolutCredentialFiles(revolut),
      readMercuryToken(mercury.tokenPath).then(() => undefined),
      validateWiseCredentialFiles(wise).then(async () => {
        await readWiseToken(wise.tokenPath);
      }),
    ]);
  }

  async listSavedRecipients(
    provider: PaymentDraftProvider,
    currency: string,
  ): Promise<SavedPaymentRecipient[]> {
    try {
      switch (provider) {
        case "revolut":
          return revolutSavedRecipients(await getRevolutClient().listCounterparties({}), currency);
        case "mercury":
          return currency === "USD"
            ? mercurySavedRecipients(await new MercuryClient(loadMercuryDraftConfig()).listRecipients())
            : [];
        case "wise": {
          const config = loadWiseDraftConfig();
          return wiseSavedRecipients(
            await new WiseClient(config).listRecipients(config.profileId, currency),
            currency,
          );
        }
      }
    } catch (error) {
      const kind = error instanceof RevolutClientError
        || error instanceof MercuryClientError
        || error instanceof WiseClientError
        ? error.kind
        : "provider";
      if (kind === "rate_limit") {
        throw new PaymentDraftToolError(provider, "rate_limited", `${provider} rate limit was reached`);
      }
      throw new PaymentDraftToolError(
        provider,
        kind === "auth" ? `${provider}_auth_unavailable` : `${provider}_provider_error`,
        `Saved ${provider} recipients could not be read`,
      );
    }
  }

  async createInvoicePaymentDraft(
    input: CreatePaymentDraftInput,
  ): Promise<InvoicePaymentDraft> {
    input.signal?.throwIfAborted();
    const applied = applySavedRecipient({
      provider: input.provider,
      invoice: input.invoice,
      saved: await this.listSavedRecipients(
        input.provider,
        input.invoice.currency?.trim().toUpperCase() ?? "",
      ),
      savedRecipientId: input.savedRecipientId,
      confirmNewRecipient: input.confirmNewRecipient,
    });
    const common = {
      inputRevisionId: input.inputRevisionId,
      invoice: applied.invoice,
      recipientType: applied.recipientType ?? input.recipientType,
      providerFields: input.providerFields ?? {},
      ...(applied.savedRecipient ? { savedRecipient: applied.savedRecipient } : {}),
    };
    const paymentRail = applied.paymentRail ?? input.paymentRail;
    try {
      switch (input.provider) {
        case "revolut":
          return {
            draft: await createRevolutInvoicePaymentDraft(
              {
                ...common,
                paymentRail: paymentRail ?? null,
                transferReasonCode: input.transferReasonCode ?? null,
              },
              this.context,
            ),
            recipient: applied.recipient,
          };
        case "mercury":
          return {
            draft: await createMercuryInvoicePaymentDraft({ ...common, paymentRail }, this.context),
            recipient: applied.recipient,
          };
        case "wise":
          return {
            draft: await createWiseInvoicePaymentDraft({ ...common, paymentRail }, this.context),
            recipient: applied.recipient,
          };
      }
    } catch (error) {
      if (
        error instanceof RevolutDraftError ||
        error instanceof MercuryDraftError ||
        error instanceof WiseDraftError
      ) {
        throw new PaymentDraftToolError(
          input.provider,
          error.code as PaymentDraftErrorCode,
          error.message,
          error.details,
        );
      }
      throw error;
    }
  }
}

export function assertPaymentProviderConfiguration(): void {
  loadRevolutDraftConfig();
  loadMercuryDraftConfig();
  loadWiseDraftConfig();
}

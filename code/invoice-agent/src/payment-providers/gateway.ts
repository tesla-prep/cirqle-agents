import type { InvoiceData } from "../invoice-domain.js";
import {
  PaymentDraftToolError,
  type PaymentDraftErrorCode,
  type PaymentDraftProvider,
  type PaymentDraftResult,
  type PaymentRecipientType,
} from "../payment-draft-domain.js";
import { readMercuryToken, loadMercuryDraftConfig } from "./mercury/config.js";
import {
  createMercuryInvoicePaymentDraft,
  MercuryDraftError,
} from "./mercury/workflow.js";
import {
  loadRevolutDraftConfig,
  validateRevolutCredentialFiles,
} from "./revolut/authentication.js";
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
  signal?: AbortSignal;
}

export interface InvoicePaymentDraftGateway {
  createInvoicePaymentDraft(
    input: CreatePaymentDraftInput,
  ): Promise<PaymentDraftResult>;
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

  async createInvoicePaymentDraft(
    input: CreatePaymentDraftInput,
  ): Promise<PaymentDraftResult> {
    input.signal?.throwIfAborted();
    try {
      switch (input.provider) {
        case "revolut":
          return await createRevolutInvoicePaymentDraft(
            {
              inputRevisionId: input.inputRevisionId,
              invoice: input.invoice,
              recipientType: input.recipientType,
              paymentRail: input.paymentRail ?? null,
              providerFields: input.providerFields ?? {},
              transferReasonCode: input.transferReasonCode ?? null,
            },
            this.context,
          );
        case "mercury":
          return await createMercuryInvoicePaymentDraft(
            {
              inputRevisionId: input.inputRevisionId,
              invoice: input.invoice,
              recipientType: input.recipientType,
              paymentRail: input.paymentRail,
              providerFields: input.providerFields ?? {},
            },
            this.context,
          );
        case "wise":
          return await createWiseInvoicePaymentDraft(
            {
              inputRevisionId: input.inputRevisionId,
              invoice: input.invoice,
              recipientType: input.recipientType,
              paymentRail: input.paymentRail,
              providerFields: input.providerFields ?? {},
            },
            this.context,
          );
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

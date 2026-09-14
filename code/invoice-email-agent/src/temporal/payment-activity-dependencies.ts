import type { InvoiceEmailConfiguration } from "../config.js";
import type { FinanceChatAgent } from "../finance-chat-agent.js";
import type {
  GBrainInvoiceClient,
  InvoiceAgentClient,
} from "../service-clients.js";

export interface PaymentDependencies {
  configuration: InvoiceEmailConfiguration;
  gbrain: GBrainInvoiceClient;
  invoiceAgent: InvoiceAgentClient;
  finance: FinanceChatAgent;
}

export type PaymentActor = {
  kind: "service" | "email_sender" | "telegram_employee" | "finance_approver" | "invoice_agent";
  reference: string;
  channel: "email" | "telegram" | "internal";
};

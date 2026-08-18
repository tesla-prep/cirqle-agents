import {
  WorkflowExecutionAlreadyStartedError,
  WorkflowNotFoundError,
  type Client,
} from "@temporalio/client";
import {
  WorkflowIdConflictPolicy,
  WorkflowIdReusePolicy,
  type RetryPolicy,
} from "@temporalio/common";

import type { InvoiceEmailConfiguration } from "../config.js";
import type {
  FinanceDecisionSignal,
  InvoiceStatusSignal,
  PaymentWorkflowInput,
  RequesterReplySignal,
} from "../domain.js";
import { stableIdentifier } from "../identifiers.js";
import {
  GMAIL_NOTIFICATION_WORKFLOW_NAME,
  INVOICE_EMAIL_SIGNALS,
  INVOICE_EMAIL_WORKFLOW_NAME,
  paymentWorkflowId,
  type GmailNotificationWorkflowInput,
} from "./contracts.js";

export class InvoiceEmailTemporalClient {
  constructor(
    private readonly client: Client,
    private readonly configuration: InvoiceEmailConfiguration,
  ) {}

  async startGmailNotification(input: GmailNotificationWorkflowInput): Promise<void> {
    await this.start(
      GMAIL_NOTIFICATION_WORKFLOW_NAME,
      `gmail-notification:${stableIdentifier("event", input.providerEventId)}`,
      input,
      {
        maximumAttempts: 5,
        initialInterval: "1 minute",
        maximumInterval: "30 minutes",
      },
    );
  }

  async startPaymentRequest(input: PaymentWorkflowInput): Promise<void> {
    await this.start(
      INVOICE_EMAIL_WORKFLOW_NAME,
      paymentWorkflowId(input.paymentRequestId),
      input,
    );
  }

  async signalStatus(input: InvoiceStatusSignal): Promise<boolean> {
    return await this.signal(
      input.paymentRequestId,
      INVOICE_EMAIL_SIGNALS.status,
      input,
    );
  }

  async signalFinanceDecision(
    paymentRequestId: string,
    input: FinanceDecisionSignal,
  ): Promise<boolean> {
    return await this.signal(
      paymentRequestId,
      INVOICE_EMAIL_SIGNALS.financeDecision,
      input,
    );
  }

  async signalRequesterReply(
    paymentRequestId: string,
    input: RequesterReplySignal,
  ): Promise<boolean> {
    return await this.signal(
      paymentRequestId,
      INVOICE_EMAIL_SIGNALS.requesterReply,
      input,
    );
  }

  private async start(
    workflowType: string,
    workflowId: string,
    input: object,
    retry?: RetryPolicy,
  ): Promise<void> {
    try {
      await this.client.withDeadline(
        Date.now() + this.configuration.temporal.rpcTimeoutMs,
        async () => await this.client.workflow.start(workflowType, {
          workflowId,
          taskQueue: this.configuration.temporal.taskQueue,
          args: [input],
          workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
          workflowIdConflictPolicy: WorkflowIdConflictPolicy.FAIL,
          ...(retry ? { retry } : {}),
          memo: { runtime: "invoice-email" },
          staticSummary: "Invoice Email durable intake",
        }),
      );
    } catch (error) {
      if (error instanceof WorkflowExecutionAlreadyStartedError) return;
      throw error;
    }
  }

  private async signal(
    paymentRequestId: string,
    signalName: string,
    payload: object,
  ): Promise<boolean> {
    try {
      await this.client.withDeadline(
        Date.now() + this.configuration.temporal.rpcTimeoutMs,
        async () => await this.client.workflow
          .getHandle(paymentWorkflowId(paymentRequestId))
          .signal(signalName, payload),
      );
      return true;
    } catch (error) {
      if (error instanceof WorkflowNotFoundError) return false;
      throw error;
    }
  }
}

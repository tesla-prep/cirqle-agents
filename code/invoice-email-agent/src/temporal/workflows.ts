import { condition } from "@temporalio/workflow";

export interface InvoiceEmailWorkflowInput {
  paymentRequestId: string;
}

/**
 * Durable lifecycle placeholder registered by the standalone service. Intake,
 * clarification, review, and status behavior are added by the dependent work
 * orders without changing the task-queue boundary.
 */
export async function invoiceEmailWorkflow(
  input: InvoiceEmailWorkflowInput,
): Promise<never> {
  void input;
  await condition(() => false);
  throw new Error("Unreachable invoice email workflow state.");
}

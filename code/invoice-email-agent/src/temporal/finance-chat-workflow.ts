import { WorkflowExecutionAlreadyStartedError, WorkflowIdReusePolicy } from "@temporalio/common";
import {
  ParentClosePolicy, condition, continueAsNew, defineSignal, getExternalWorkflowHandle, log, patched,
  proxyActivities, setHandler, startChild,
} from "@temporalio/workflow";
import { FINANCE_CHAT_SIGNAL, type FinanceChatMessage } from "../finance-chat-contracts.js";
import { INVOICE_EMAIL_SIGNALS, INVOICE_EMAIL_WORKFLOW_NAME, paymentWorkflowId } from "./contracts.js";
import type { FinanceChatActivities } from "./finance-chat-activities.js";
import type { invoiceEmailWorkflow } from "./workflows.js";

// Before this patch the finance chat could not submit an invoice.
const FINANCE_INTAKE_PATCH = "jeff-finance-intake-v1";

const incoming = defineSignal<[FinanceChatMessage]>(FINANCE_CHAT_SIGNAL);
const turns = proxyActivities<FinanceChatActivities>({
  startToCloseTimeout: "5 minutes", scheduleToCloseTimeout: "15 minutes",
  retry: { maximumAttempts: 3 },
});
// deliverFinanceTurn records its intent before sending and stops when the
// intent exists, so a retry repeats only work that happened before a send.
const delivery = proxyActivities<FinanceChatActivities>({
  startToCloseTimeout: "1 minute", retry: { maximumAttempts: 3 },
});
export async function financeChatWorkflow(
  history: string[] = [], pending: FinanceChatMessage[] = [],
): Promise<void> {
  const seen = new Set<string>();
  setHandler(incoming, message => {
    if (!seen.has(message.updateId)) { seen.add(message.updateId); pending.push(message); }
  });
  for (let count = 0; count < 50; count++) {
    await condition(() => pending.length > 0);
    const message = pending.shift()!;
    try {
      const turn = await turns.prepareFinanceTurn(message, history);
      if (turn.intake && patched(FINANCE_INTAKE_PATCH)) {
        try {
          await startChild<typeof invoiceEmailWorkflow>(INVOICE_EMAIL_WORKFLOW_NAME, {
            workflowId: paymentWorkflowId(turn.intake.paymentRequestId),
            args: [turn.intake],
            parentClosePolicy: ParentClosePolicy.ABANDON,
            workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
            memo: { paymentRequestId: turn.intake.paymentRequestId, runtime: "invoice-email" },
            staticSummary: "Invoice submitted in the finance chat",
          });
        } catch (error) {
          // A retried turn finds the invoice already started.
          if (!(error instanceof WorkflowExecutionAlreadyStartedError)) throw error;
        }
      }
      if (turn.paymentRequestId && turn.decision) {
        await getExternalWorkflowHandle(paymentWorkflowId(turn.paymentRequestId))
          .signal(INVOICE_EMAIL_SIGNALS.financeDecision, turn.decision);
      }
      try { await delivery.deliverFinanceTurn(message, turn.resultReference); }
      catch { log.warn("jeff_finance_reply_undelivered", { updateId: message.updateId }); }
      history = [...history.filter(id => id !== turn.resultReference), turn.resultReference].slice(-12);
    } catch {
      try { await delivery.reportFinanceFailure(message); }
      catch { /* Keep the chat available; uncertain deliveries require operator inspection. */ }
    }
  }
  await continueAsNew<typeof financeChatWorkflow>(history, pending);
}

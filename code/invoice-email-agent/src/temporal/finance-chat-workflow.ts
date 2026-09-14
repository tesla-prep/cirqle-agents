import { condition, continueAsNew, defineSignal, getExternalWorkflowHandle, proxyActivities, setHandler } from "@temporalio/workflow";
import { FINANCE_CHAT_SIGNAL, type FinanceChatMessage } from "../finance-chat-contracts.js";
import { INVOICE_EMAIL_SIGNALS, paymentWorkflowId } from "./contracts.js";
import type { FinanceChatActivities } from "./finance-chat-activities.js";

const incoming = defineSignal<[FinanceChatMessage]>(FINANCE_CHAT_SIGNAL);
const turns = proxyActivities<FinanceChatActivities>({
  startToCloseTimeout: "5 minutes", scheduleToCloseTimeout: "15 minutes",
  retry: { maximumAttempts: 3 },
});
const delivery = proxyActivities<FinanceChatActivities>({
  startToCloseTimeout: "1 minute", retry: { maximumAttempts: 1 },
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
      if (turn.paymentRequestId && turn.decision) {
        await getExternalWorkflowHandle(paymentWorkflowId(turn.paymentRequestId))
          .signal(INVOICE_EMAIL_SIGNALS.financeDecision, turn.decision);
      }
      try { await delivery.deliverFinanceTurn(message, turn.resultReference); }
      catch { /* Ambiguous Telegram sends are never automatically repeated. */ }
      history = [...history.filter(id => id !== turn.resultReference), turn.resultReference].slice(-12);
    } catch {
      try { await delivery.reportFinanceFailure(message); }
      catch { /* Keep the chat available; uncertain deliveries require operator inspection. */ }
    }
  }
  await continueAsNew<typeof financeChatWorkflow>(history, pending);
}

import {
  allHandlersFinished,
  condition,
  continueAsNew,
  defineQuery,
  defineUpdate,
  proxyActivities,
  setHandler,
} from "@temporalio/workflow";

import type { CustomerConversationEvent } from "../contracts.js";
import { CustomerConversation } from "./conversation.js";
import {
  ADMIT_CUSTOMER_EVENT_UPDATE,
  CUSTOMER_CONVERSATION_STATE_QUERY,
  type CustomerConversationStateQuery,
  type CustomerConversationWorkflowInput,
  type CustomerFacingActivities,
} from "./contracts.js";

const MAX_EVENTS_PER_RUN = 500;

/** Reads a remote system; a retry costs only latency. */
const READ_OPTIONS = {
  startToCloseTimeout: "45 seconds",
  scheduleToCloseTimeout: "2 minutes",
  retry: {
    maximumAttempts: 2,
    initialInterval: "1 second",
    maximumInterval: "5 seconds",
  },
} as const;

/** Writes durable state under an idempotent id, so retrying is safe. */
const RECORD_OPTIONS = {
  startToCloseTimeout: "30 seconds",
  scheduleToCloseTimeout: "2 minutes",
  retry: {
    maximumAttempts: 3,
    initialInterval: "1 second",
    maximumInterval: "10 seconds",
  },
} as const;

/** Sends to the customer. Never retried: a replay could double-send. */
const SEND_ONCE_OPTIONS = {
  startToCloseTimeout: "30 seconds",
  scheduleToCloseTimeout: "30 seconds",
  retry: { maximumAttempts: 1 },
} as const;

/** Read-only reconciliation of a send whose result is unknown. */
const RECONCILE_OPTIONS = {
  startToCloseTimeout: "30 seconds",
  scheduleToCloseTimeout: "1 minute",
  retry: { maximumAttempts: 2, initialInterval: "1 second" },
} as const;

const {
  assessReceptionPurpose,
  getRespondRoutingHistory,
  getCustomerRoutingStatus,
  getCurrentProviderOwner,
  prepareReceptionAcknowledgement,
} = proxyActivities<
  Pick<
    CustomerFacingActivities,
    | "assessReceptionPurpose"
    | "getRespondRoutingHistory"
    | "getCustomerRoutingStatus"
    | "getCurrentProviderOwner"
    | "prepareReceptionAcknowledgement"
  >
>(READ_OPTIONS);

const {
  recordAutomationPermission,
  recordRoutingDecision,
  recordEffectIntent,
  recordEffectReceipt,
  recordDestinationActivation,
  ensureRespondAssignment,
  ensureDestinationHandoff,
  recordConversationOutcome,
} = proxyActivities<
  Pick<
    CustomerFacingActivities,
    | "recordAutomationPermission"
    | "recordRoutingDecision"
    | "recordEffectIntent"
    | "recordEffectReceipt"
    | "recordDestinationActivation"
    | "ensureRespondAssignment"
    | "ensureDestinationHandoff"
    | "recordConversationOutcome"
  >
>(RECORD_OPTIONS);

const { prepareDestinationTurn, revalidateDestinationReply } = proxyActivities<
  Pick<
    CustomerFacingActivities,
    "prepareDestinationTurn" | "revalidateDestinationReply"
  >
>({
  startToCloseTimeout: "1 minute",
  scheduleToCloseTimeout: "3 minutes",
  retry: READ_OPTIONS.retry,
});

const { sendRespondAcknowledgement, sendAgentReply } = proxyActivities<
  Pick<CustomerFacingActivities, "sendRespondAcknowledgement" | "sendAgentReply">
>(SEND_ONCE_OPTIONS);

const { addInternalHandoffComment } = proxyActivities<
  Pick<CustomerFacingActivities, "addInternalHandoffComment">
>(SEND_ONCE_OPTIONS);

const {
  reconcileAgentReply,
  reconcileRespondAcknowledgement,
  prepareRecoveryNudge,
} = proxyActivities<
  Pick<
    CustomerFacingActivities,
    | "reconcileAgentReply"
    | "reconcileRespondAcknowledgement"
    | "prepareRecoveryNudge"
  >
>(RECONCILE_OPTIONS);

const admitEvent = defineUpdate<void, [CustomerConversationEvent]>(
  ADMIT_CUSTOMER_EVENT_UPDATE,
);
const stateQuery = defineQuery<CustomerConversationStateQuery>(
  CUSTOMER_CONVERSATION_STATE_QUERY,
);

function now(): string {
  return new Date(Date.now()).toISOString();
}


const activities: CustomerFacingActivities = {
  assessReceptionPurpose,
  getRespondRoutingHistory,
  getCustomerRoutingStatus,
  getCurrentProviderOwner,
  prepareReceptionAcknowledgement,
  recordAutomationPermission,
  recordRoutingDecision,
  recordEffectIntent,
  recordEffectReceipt,
  recordDestinationActivation,
  ensureRespondAssignment,
  ensureDestinationHandoff,
  addInternalHandoffComment,
  recordConversationOutcome,
  prepareDestinationTurn,
  revalidateDestinationReply,
  sendRespondAcknowledgement,
  sendAgentReply,
  reconcileAgentReply,
  reconcileRespondAcknowledgement,
  prepareRecoveryNudge,
};

export async function customerConversationWorkflow(
  input: CustomerConversationWorkflowInput,
): Promise<never> {
  const conversation = new CustomerConversation(
    activities,
    now,
    input.contactId,
    input.carry,
  );

  setHandler(admitEvent, event => conversation.admit(event), {
    validator: (event: CustomerConversationEvent): void => {
      if (event.contactId !== input.contactId) {
        throw new Error("Customer event belongs to another conversation.");
      }
    },
  });
  setHandler(stateQuery, () => conversation.state());

  for (;;) {
    const pending = conversation.pendingRecoveryNudge();
    if (!conversation.hasPendingEvents() && pending != null) {
      const dueInMs = Math.max(
        1,
        new Date(pending.dueAt).getTime() - Date.now(),
      );
      const interrupted = await condition(
        () => conversation.hasPendingEvents() || conversation.barrierRaised(),
        dueInMs,
      );
      if (!interrupted) {
        await conversation.sendPendingRecoveryNudge();
      } else if (conversation.barrierRaised()) {
        conversation.cancelRecoveryNudge();
      }
      if (!conversation.hasPendingEvents()) continue;
    } else {
      await condition(() => conversation.hasPendingEvents());
    }
    await conversation.drainQueue();
    if (conversation.processedEventCount() < MAX_EVENTS_PER_RUN) continue;
    await condition(allHandlersFinished);
    return await continueAsNew<typeof customerConversationWorkflow>({
      contactId: input.contactId,
      carry: conversation.carry(),
    });
  }
}

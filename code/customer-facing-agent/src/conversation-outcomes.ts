import type { ConversationOutcome, DestinationConversationState, InboundCustomerMessage } from "./contracts.js";
import { salesCallbackRequested } from "./customer-guardrails.js";

function outcomeCustomer(
  turn: InboundCustomerMessage,
  recordId: string | null,
): ConversationOutcome["customer"] {
  return {
    hubspotRecordId: recordId,
    email: turn.identifiers.email,
    phone: turn.identifiers.phone,
  };
}

export function salesOutcome(
  decisionId: string,
  turn: InboundCustomerMessage,
  qualification: DestinationConversationState["sales"]["qualification"],
  selectedGoalId: string | null,
): ConversationOutcome {
  return {
    schemaVersion: "1",
    outcomeId: decisionId,
    producer: "sales_agent",
    customer: outcomeCustomer(turn, null),
    properties: {
      customer_agent_last_owner: "sales",
      customer_agent_last_outcome: selectedGoalId ?? "qualification_in_progress",
      customer_agent_sales_qualification: JSON.stringify(qualification),
    },
    followUp: null,
  };
}

export function supportOutcome(
  decisionId: string,
  turn: InboundCustomerMessage,
  recordId: string,
): ConversationOutcome {
  return {
    schemaVersion: "1",
    outcomeId: decisionId,
    producer: "customer_support_agent",
    customer: outcomeCustomer(turn, recordId),
    properties: {
      customer_agent_last_owner: "support",
      customer_agent_last_outcome: "information_provided",
    },
    followUp: null,
  };
}

export function handoffOutcome(
  decisionId: string,
  destination: "sales" | "support",
  turn: InboundCustomerMessage,
): ConversationOutcome {
  return {
    schemaVersion: "1",
    outcomeId: decisionId,
    producer: destination === "sales" ? "sales_agent" : "customer_support_agent",
    customer: outcomeCustomer(turn, null),
    properties: {
      customer_agent_last_owner: destination,
      customer_agent_last_outcome: "human_handoff",
    },
    followUp: null,
  };
}

/** A person picking this up needs the customer's own words to call them back. */
export function salesPolicyHandoffOutcome(
  decisionId: string,
  turn: InboundCustomerMessage,
  customerText: string,
): ConversationOutcome {
  const base = handoffOutcome(decisionId, "sales", turn);
  if (!salesCallbackRequested(customerText)) return base;
  return {
    ...base,
    properties: {
      ...base.properties,
      customer_agent_sales_callback_request: customerText.slice(0, 10_000),
    },
  };
}

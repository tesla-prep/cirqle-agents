import type {
  CustomerConversationEvent,
  InboundCustomerMessage,
  ProviderOwner,
} from "./contracts.js";

export function eventRequiresImmediateTakeover(
  event: CustomerConversationEvent,
): boolean {
  return (
    event.kind === "operator_message" ||
    event.providerOwner === "human" ||
    event.providerOwner === "unrecognized"
  );
}

export type HumanControlState = {
  humanControlled: boolean;
  humanAssigned: boolean;
  takenAt: string | null;
  lastOperatorActivityAt: string | null;
};

export const initialHumanControlState: HumanControlState = {
  humanControlled: false,
  humanAssigned: false,
  takenAt: null,
  lastOperatorActivityAt: null,
};

export type ConversationGenerationState = {
  id: string;
  threadKey: string;
  channel: InboundCustomerMessage["channel"];
  lastCustomerMessageAt: string;
};

function milliseconds(value: string): number {
  return new Date(value).getTime();
}

export function applyProviderAssignment(
  state: HumanControlState,
  owner: ProviderOwner,
  occurredAt: string,
): HumanControlState {
  if (owner === "human" || owner === "unrecognized") {
    if (state.humanControlled) return { ...state, humanAssigned: true };
    return {
      humanControlled: true,
      humanAssigned: true,
      takenAt: occurredAt,
      lastOperatorActivityAt: occurredAt,
    };
  }
  return { ...state, humanAssigned: false };
}

export function applyOperatorTakeover(
  state: HumanControlState,
  occurredAt: string,
): HumanControlState {
  return {
    ...state,
    humanControlled: true,
    takenAt: state.takenAt ?? occurredAt,
    lastOperatorActivityAt: occurredAt,
  };
}

export function evaluateAutomationPermission(
  state: HumanControlState,
  evaluatedAt: string,
  inactivityMs: number,
): {
  state: HumanControlState;
  allowed: boolean;
  reason:
    | "automation_available"
    | "human_assigned"
    | "operator_takeover_window"
    | "human_takeover_expired";
} {
  if (!state.humanControlled) {
    return { state, allowed: true, reason: "automation_available" };
  }
  if (state.humanAssigned) {
    return { state, allowed: false, reason: "human_assigned" };
  }
  const lastOperatorActivityAt = state.lastOperatorActivityAt ?? state.takenAt;
  if (
    lastOperatorActivityAt === null ||
    milliseconds(evaluatedAt) - milliseconds(lastOperatorActivityAt) < inactivityMs
  ) {
    return { state, allowed: false, reason: "operator_takeover_window" };
  }
  return {
    state: initialHumanControlState,
    allowed: true,
    reason: "human_takeover_expired",
  };
}

export function advanceConversationGeneration(
  current: ConversationGenerationState | null,
  turn: InboundCustomerMessage,
  idleMs: number,
): ConversationGenerationState {
  if (turn.channel === "email") {
    return {
      id: `generation:${turn.eventId}`,
      threadKey: turn.threadKey,
      channel: turn.channel,
      lastCustomerMessageAt: turn.occurredAt,
    };
  }
  const isNew =
    current === null ||
    current.channel === "email" ||
    current.threadKey !== turn.threadKey ||
    milliseconds(turn.occurredAt) -
        milliseconds(current.lastCustomerMessageAt) >=
      idleMs;
  if (isNew) {
    return {
      id: `generation:${turn.eventId}`,
      threadKey: turn.threadKey,
      channel: turn.channel,
      lastCustomerMessageAt: turn.occurredAt,
    };
  }
  return {
    ...current,
    lastCustomerMessageAt:
      milliseconds(turn.occurredAt) > milliseconds(current.lastCustomerMessageAt)
        ? turn.occurredAt
        : current.lastCustomerMessageAt,
  };
}

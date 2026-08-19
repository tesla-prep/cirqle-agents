import type { CommunicationChannel } from "./contracts.js";

/**
 * The agent's own fixed sentences. Email is the only channel that reads as a
 * letter, so it is the only one that gets a greeting and a sign-off; every
 * canned message goes through here so that rule lives in one place.
 */
function frameForChannel(
  channel: CommunicationChannel,
  body: string,
): string {
  return channel === "email" ? `Hello,\n\n${body}\n\nBest,\nCIRQLE` : body;
}

export function identityChallengeCopy(channel: CommunicationChannel): string {
  return frameForChannel(
    channel,
    "For security, please confirm the email address or phone number on the account.",
  );
}

export function deescalationCopy(channel: CommunicationChannel): string {
  return frameForChannel(
    channel,
    "I’m sorry this has been frustrating. I’ll bring in a member of our team to help.",
  );
}

export function recoveryNudgeCopy(channel: CommunicationChannel): string {
  return frameForChannel(channel, "Would you like to continue?");
}

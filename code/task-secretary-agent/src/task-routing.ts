import { z } from "zod";

import type { GBrainClientCredentials } from "./gbrain-client-credentials.js";
import { requestStructuredOutput } from "./gbrain-model.js";
import { readableAttachments } from "./qbrain-chat-day.js";
import type { RoutingExample } from "./decision-journal.js";
import type { ChatDay, TaskProposalDraft, TaskRouting } from "./task-proposals.js";
import type { TelegramPerson } from "./team.js";

const CONTEXT_BEFORE = 10;
const CONTEXT_AFTER = 3;
const CONTEXT_TEXT_LIMIT = 600;

const routingSchema = z
  .object({ telegramUserId: z.number().int().nullable(), reason: z.string() })
  .strict();

const INSTRUCTIONS = `You decide which CIRQLE team member has to review one task found in a work chat.

people is the list of team members who review tasks: telegramUserId, name and username from their Telegram profile. Pick the person the task is assigned to in the chat: the person it is addressed to by name ("Алина, сделай…"), the person who committed to do it, or the other person of a two-person chat (a chat titled like "Liza P x Andrey D", or a private chat). A name in the chat may be written differently from the list: another script (Алина / Alina), a short or full form (Саша / Александра), a nickname, an emoji, the username. Match by meaning, but return only a telegramUserId from people.

Return telegramUserId null when nobody is named or implied, when the person is not in people, or when two or more people fit equally. Never guess.

pastDecisions are the team's recent answers on earlier tasks: who the bot picked ("unsure" when nobody), who answered and how. approve or reject by a person means the task was theirs; not_mine means it was not theirs; forward means the owner sent it to forwardedTo, who is the right person. Use them to learn which names belong to whom.

reason: one short sentence in Russian with the words or the fact the choice rests on, or why nobody fits.`;

function contextAround(day: ChatDay, messageId: number): { author: string; text: string }[] {
  const index = day.messages.findIndex(message => message.messageId === messageId);
  return day.messages
    .slice(Math.max(0, index - CONTEXT_BEFORE), index + CONTEXT_AFTER + 1)
    .map(message => ({
      author: message.author,
      text: (message.text || readableAttachments(message.attachments)).slice(0, CONTEXT_TEXT_LIMIT),
    }));
}

export class TaskRouter {
  constructor(
    private readonly gbrainUrl: string,
    private readonly credentials: GBrainClientCredentials,
  ) {}

  async route(
    day: ChatDay,
    draft: TaskProposalDraft,
    people: readonly TelegramPerson[],
    pastDecisions: readonly RoutingExample[],
  ): Promise<TaskRouting> {
    const input = JSON.stringify({
      chat: day.chatTitle,
      chatType: day.chatType,
      task: { title: draft.title, summary: draft.summary, assigneeAsNamed: draft.assignee },
      taskMessage: { author: draft.author, text: draft.quote },
      chatContext: contextAround(day, draft.messageId),
      people,
      pastDecisions,
    });
    let answer: z.infer<typeof routingSchema>;
    try {
      answer = await requestStructuredOutput(this.gbrainUrl, this.credentials, {
        name: "task_routing",
        instructions: INSTRUCTIONS,
        input,
        schema: routingSchema,
      });
    } catch (error) {
      console.warn("task_secretary_routing_failed", {
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
      return { picked: null, reason: "Не удалось определить исполнителя." };
    }
    const { telegramUserId, reason } = answer;
    const picked = people.some(person => person.telegramUserId === telegramUserId)
      ? telegramUserId
      : null;
    return { picked, reason: reason.trim() };
  }
}

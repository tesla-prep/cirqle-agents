import { z } from "zod";

import type { GBrainClientCredentials } from "./gbrain-client-credentials.js";
import { readableAttachments } from "./qbrain-chat-day.js";
import {
  telegramMessageLink,
  type ChatDay,
  type ChatMessage,
  type KnownTask,
  type TaskProposalDraft,
} from "./task-proposals.js";

const QUOTE_LIMIT = 1_500;

const extractedTasksSchema = z
  .object({
    tasks: z.array(
      z
        .object({
          messageId: z.number().int(),
          title: z.string(),
          summary: z.string(),
          assignee: z.string().nullable(),
          dueDate: z.string().nullable(),
          duePhrase: z.string().nullable(),
        })
        .strict(),
    ),
  })
  .strict();

type ExtractedTask = z.infer<typeof extractedTasksSchema>["tasks"][number];

const responsesOutputSchema = z.object({
  output: z.array(
    z.object({
      type: z.string(),
      content: z
        .array(z.object({ type: z.string(), text: z.string().optional() }))
        .optional(),
    }),
  ),
});

const extractedTasksJsonSchema = Object.fromEntries(
  Object.entries(z.toJSONSchema(extractedTasksSchema)).filter(
    ([keyword]) => keyword !== "$schema",
  ),
);

const INSTRUCTIONS = `You read new messages from one CIRQLE work chat and find tasks for the company owner's task board.

A task is a concrete piece of work that someone in the chat asks a person to do, or that a person commits to do. Skip greetings, chit-chat, questions answered in the chat, status reports and work that is already done. Several messages about the same work are one task: use the message that states it best.

A message may have attachments: QBrain's transcript of a voice message or video, or its description of a picture or a file. A voice transcript is the author's own words: find tasks in it as in text. A picture description is context for the message; propose a task from a picture alone only when it clearly asks someone to do work.

knownTasks are tasks that are already open on the board or already waiting for the owner's decision; each has a title, an assignee, a dueDate and a summary. Compare by meaning, not by wording:
- the same work for the same person as a known task is a duplicate: skip it, even when it is phrased differently;
- the same work for a different person is a new task: return it;
- a question about a known task, a reminder, or a new deadline or detail for it is not a new task: skip it;
- when a known task or the new one has no assignee, decide from the work and the chat whether it is the same task.

For every task return:
- messageId: the id of the message that states the task;
- title: a short imperative title in Russian, at most 80 characters;
- summary: one or two sentences in Russian with what has to be done and the expected result;
- assignee: the person who has to do it, exactly as the chat names them, or null when nobody is named;
- dueDate: YYYY-MM-DD only when the message names a deadline for this work, the date by which it has to be done ("к пятнице", "до 10 ноября", "by Thursday", "сегодня"); otherwise null;
- duePhrase: the exact words of the message that name that deadline, copied verbatim; null when dueDate is null.

A date of an event that the work is for (a party, a meeting, a trip, a launch) is not a deadline: "закажи фотографа на корпоратив 20 ноября" has no dueDate, even though the work has to be done before the event. Resolve a date against the message's localTime. For a weekday ("до вторника", "к пятнице", "by Thursday") take the date from the message's nextWeekdays: a weekday that is the message's own weekday means the same weekday next week, not today.

Never invent a deadline or an assignee. Return an empty list when there are no new tasks.`;

function isCalendarDate(value: string | null): value is string {
  if (value === null || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value);
}

export function toTaskProposalDrafts(
  day: ChatDay,
  freshMessages: readonly ChatMessage[],
  tasks: readonly ExtractedTask[],
): TaskProposalDraft[] {
  const messages = new Map(freshMessages.map(message => [message.messageId, message]));
  const tasksPerMessage = new Map<number, number>();
  return tasks.flatMap(task => {
    const message = messages.get(task.messageId);
    const title = task.title.trim();
    if (!message || title === "") return [];
    const taskNumber = (tasksPerMessage.get(message.messageId) ?? 0) + 1;
    tasksPerMessage.set(message.messageId, taskNumber);
    const duePhrase = task.duePhrase?.trim().toLowerCase() ?? "";
    const dueNamed =
      duePhrase !== "" &&
      `${message.text}\n${message.attachments}`.toLowerCase().includes(duePhrase) &&
      isCalendarDate(task.dueDate);
    return [
      {
        proposalKey: `${day.chatId}/${message.messageId}/${message.attachments ? "a" : ""}${taskNumber}`,
        chatId: day.chatId,
        chatTitle: day.chatTitle,
        messageId: message.messageId,
        messageLink: telegramMessageLink(day.chatId, message.messageId),
        sentAt: message.sentAt,
        author: message.author,
        quote: (message.text || readableAttachments(message.attachments)).slice(0, QUOTE_LIMIT),
        title,
        summary: task.summary.trim(),
        assignee: task.assignee?.trim() || null,
        dueDate: dueNamed ? task.dueDate : null,
      },
    ];
  });
}

export class TaskExtractor {
  private readonly localTime: Intl.DateTimeFormat;
  private readonly localDate: Intl.DateTimeFormat;

  constructor(
    private readonly gbrainUrl: string,
    private readonly credentials: GBrainClientCredentials,
    timeZone: string,
  ) {
    this.localTime = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      weekday: "long",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
    this.localDate = new Intl.DateTimeFormat("en-CA", { timeZone });
  }

  private nextWeekdays(sentAt: string): Record<string, string> {
    const localDate = Date.parse(`${this.localDate.format(new Date(sentAt))}T00:00:00Z`);
    return Object.fromEntries(
      [1, 2, 3, 4, 5, 6, 7].map(days => {
        const date = new Date(localDate + days * 24 * 60 * 60 * 1_000);
        return [
          date.toLocaleDateString("en-US", { timeZone: "UTC", weekday: "long" }),
          date.toISOString().slice(0, 10),
        ];
      }),
    );
  }

  async extract(
    day: ChatDay,
    freshMessages: readonly ChatMessage[],
    knownTasks: readonly KnownTask[],
  ): Promise<TaskProposalDraft[]> {
    const input = JSON.stringify({
      chat: day.chatTitle,
      knownTasks,
      messages: freshMessages.map(message => ({
        messageId: message.messageId,
        localTime: this.localTime.format(new Date(message.sentAt)),
        nextWeekdays: this.nextWeekdays(message.sentAt),
        author: message.author,
        text: message.text,
        ...(message.attachments ? { attachments: message.attachments } : {}),
      })),
    });
    return toTaskProposalDrafts(day, freshMessages, await this.requestTasks(input));
  }

  private async requestTasks(input: string): Promise<ExtractedTask[]> {
    const response = await this.credentials.fetch(
      "model_invocation",
      new URL("/v1/responses", this.gbrainUrl),
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "codex",
          instructions: INSTRUCTIONS,
          input: [{ role: "user", content: input }],
          text: {
            format: {
              type: "json_schema",
              name: "chat_tasks",
              schema: extractedTasksJsonSchema,
              strict: true,
            },
          },
          store: false,
        }),
      },
    );
    if (!response.ok) {
      throw new Error(`Task extraction model request failed with status ${response.status}.`);
    }
    const text = responsesOutputSchema
      .parse(await response.json())
      .output.flatMap(item => item.content ?? [])
      .find(content => content.type === "output_text")?.text;
    if (text === undefined) throw new Error("Task extraction returned no text.");
    return extractedTasksSchema.parse(JSON.parse(text)).tasks;
  }
}

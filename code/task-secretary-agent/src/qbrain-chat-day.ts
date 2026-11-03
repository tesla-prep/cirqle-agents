import type { ChatDay, ChatMessage } from "./task-proposals.js";

const MESSAGE_HEADER = /^### (\d{2}:\d{2}:\d{2})Z - (.+)$/;
const MESSAGE_ID = /^- Message id: `(\d+)`$/;

function metadata(markdown: string, label: string): string | undefined {
  return new RegExp("^- " + label + ": `?([^`\\n]+?)`?$", "m").exec(markdown)?.[1];
}

function unescapeMarkdown(value: string): string {
  return value.replace(/\\(.)/g, "$1");
}

function withContent(messages: readonly ChatMessage[]): ChatMessage[] {
  return messages
    .map(message => ({
      ...message,
      text: message.text.trim() === "[no text body]" ? "" : message.text.trim(),
      attachments: message.attachments.trim(),
    }))
    .filter(
      message => message.messageId > 0 && (message.text !== "" || message.attachments !== ""),
    );
}

export function parseChatDay(markdown: string): ChatDay {
  const chatId = metadata(markdown, "Chat id");
  const chatDate = metadata(markdown, "Chat date");
  if (!chatId || !chatDate) {
    throw new Error("Telegram chat-day page has no chat id or chat date.");
  }
  const messages: ChatMessage[] = [];
  let current: ChatMessage | undefined;
  let section: "metadata" | "body" | "attachments" = "metadata";
  for (const line of markdown.split("\n")) {
    const header = MESSAGE_HEADER.exec(line);
    if (header?.[1] && header[2]) {
      current = {
        messageId: 0,
        sentAt: `${chatDate}T${header[1]}.000Z`,
        author: unescapeMarkdown(header[2]),
        text: "",
        attachments: "",
      };
      messages.push(current);
      section = "metadata";
      continue;
    }
    if (!current) continue;
    const messageId = MESSAGE_ID.exec(line)?.[1];
    if (section === "metadata" && messageId) {
      current.messageId = Number(messageId);
    } else if (section !== "attachments" && line.startsWith(">")) {
      current.text += `${section === "body" ? "\n" : ""}${line.replace(/^> ?/, "")}`;
      section = "body";
    } else if (section === "body" || (section === "attachments" && line.trim() !== "")) {
      section = "attachments";
      if (line.trim() !== "") current.attachments += `${line.replace(/^> ?/, "")}\n`;
    }
  }
  return {
    chatId,
    chatTitle: metadata(markdown, "Chat title") ?? chatId,
    chatType: metadata(markdown, "Chat type") ?? "",
    messages: withContent(messages),
  };
}

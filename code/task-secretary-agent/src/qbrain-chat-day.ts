import type { ChatDay, ChatMessage } from "./task-proposals.js";

const MESSAGE_HEADER = /^### (\d{2}:\d{2}:\d{2})Z - (.+)$/;
const MESSAGE_ID = /^- Message id: `(\d+)`$/;

function metadata(markdown: string, label: string): string | undefined {
  return new RegExp("^- " + label + ": `?([^`\\n]+?)`?$", "m").exec(markdown)?.[1];
}

function unescapeMarkdown(value: string): string {
  return value.replace(/\\(.)/g, "$1");
}

export function parseChatDay(markdown: string): ChatDay {
  const chatId = metadata(markdown, "Chat id");
  const chatDate = metadata(markdown, "Chat date");
  if (!chatId || !chatDate) {
    throw new Error("Telegram chat-day page has no chat id or chat date.");
  }
  const messages: ChatMessage[] = [];
  let current: ChatMessage | undefined;
  let quoteState: "before" | "inside" | "after" = "before";
  for (const line of markdown.split("\n")) {
    const header = MESSAGE_HEADER.exec(line);
    if (header?.[1] && header[2]) {
      current = {
        messageId: 0,
        sentAt: `${chatDate}T${header[1]}.000Z`,
        author: unescapeMarkdown(header[2]),
        text: "",
      };
      messages.push(current);
      quoteState = "before";
      continue;
    }
    if (!current) continue;
    const messageId = MESSAGE_ID.exec(line)?.[1];
    if (messageId) {
      current.messageId = Number(messageId);
    } else if (line.startsWith(">") && quoteState !== "after") {
      current.text += `${quoteState === "inside" ? "\n" : ""}${line.replace(/^> ?/, "")}`;
      quoteState = "inside";
    } else if (quoteState === "inside") {
      quoteState = "after";
    }
  }
  return {
    chatId,
    chatTitle: metadata(markdown, "Chat title") ?? chatId,
    chatType: metadata(markdown, "Chat type") ?? "",
    messages: messages
      .map(message => ({ ...message, text: message.text.trim() }))
      .filter(
        message =>
          message.messageId > 0 &&
          message.text !== "" &&
          message.text !== "[no text body]",
      ),
  };
}

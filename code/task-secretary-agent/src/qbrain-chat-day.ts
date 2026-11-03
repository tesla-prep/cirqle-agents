import type { ChatDay, ChatMessage } from "./task-proposals.js";

const MESSAGE_HEADER = /^### (\d{2}:\d{2}:\d{2})Z - (.+)$/;
const MESSAGE_ID = /^- Message id: `(\d+)`$/;
const ATTACHMENT_COUNT = /^- Attachment metadata count: `?(\d+)`?$/;

function metadata(markdown: string, label: string): string | undefined {
  return new RegExp("^- " + label + ": `?([^`\\n]+?)`?$", "m").exec(markdown)?.[1];
}

function unescapeMarkdown(value: string): string {
  return value.replace(/\\(.)/g, "$1");
}

const ATTACHMENT_LABEL = /^([A-Z][a-z]+(?: [a-z]+)*) \(([^)]*)\):\s*(.*)$/;
const SUBHEADING = /^#{4,} (.+)$/;
const SUBHEADINGS: Readonly<Record<string, string>> = {
  "Visible text": "Текст на картинке:",
  "Notable details": "Детали:",
};

function readableLine(line: string): string | undefined {
  const label = ATTACHMENT_LABEL.exec(line);
  if (label?.[1] && label[2] !== undefined) {
    if (label[1].startsWith("Voice")) return "🎤 голосовое:";
    if (label[1].startsWith("Image")) return "🖼 картинка:";
    if (label[2] === "transcript") return "🎬 видео:";
    return label[3] ? `📎 файл ${unescapeMarkdown(label[3])}:` : "📎 вложение:";
  }
  if (/^#{1,3} /.test(line) || line.startsWith("- Visual content type:")) return undefined;
  const subheading = SUBHEADING.exec(line)?.[1];
  if (subheading) return SUBHEADINGS[subheading] ?? `${subheading}:`;
  return unescapeMarkdown(line.replace(/\*\*(.+?)\*\*/g, "$1"));
}

export function readableAttachments(attachments: string): string {
  return attachments
    .split("\n")
    .flatMap(line => readableLine(line) ?? [])
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function withContent(messages: readonly ChatMessage[]): ChatMessage[] {
  return messages
    .map(message => ({
      ...message,
      text: message.text.trim() === "[no text body]" ? "" : message.text.trim(),
      attachments: message.attachments.trim(),
      mediaPending: message.mediaPending && message.attachments.trim() === "",
    }))
    .filter(
      message =>
        message.messageId > 0 &&
        (message.text !== "" || message.attachments !== "" || message.mediaPending),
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
        mediaPending: false,
      };
      messages.push(current);
      section = "metadata";
      continue;
    }
    if (!current) continue;
    if (line.startsWith("## ")) break;
    const messageId = MESSAGE_ID.exec(line)?.[1];
    const attachmentCount = ATTACHMENT_COUNT.exec(line)?.[1];
    if (section === "metadata" && messageId) {
      current.messageId = Number(messageId);
    } else if (section === "metadata" && attachmentCount) {
      current.mediaPending = Number(attachmentCount) > 0;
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

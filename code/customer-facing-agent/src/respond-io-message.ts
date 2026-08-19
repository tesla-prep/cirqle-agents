/**
 * Respond.io reports the same message through two wire formats: the webhook
 * payload carries an email body in `message`, the messaging API carries it in
 * `text`. Both are read here so a turn and its routing history describe the
 * customer identically.
 */
export type RespondIoMessageContent = {
  type: string;
  text?: string | undefined;
  message?: string | undefined;
  subject?: string | undefined;
  title?: string | undefined;
  address?: string | undefined;
  interactive?:
    | {
        body?: { text?: string | undefined } | undefined;
        action?:
          | {
              name?: string | undefined;
              description?: string | undefined;
              short_description?: string | null | undefined;
            }
          | undefined;
      }
    | undefined;
};

function joined(parts: readonly (string | null | undefined)[], separator: string): string | null {
  const text = parts
    .filter((part): part is string => typeof part === "string" && part.length > 0)
    .join(separator);
  return text.length > 0 ? text : null;
}

export function respondIoMessageText(
  content: RespondIoMessageContent,
): string | null {
  if (content.type === "text") return content.text ?? null;
  if (content.type === "email") {
    return joined([content.subject, content.message ?? content.text], "\n\n");
  }
  if (content.type === "quick_reply") return content.title ?? null;
  if (content.type === "location") return content.address ?? null;
  if (content.type === "whatsapp_interactive") {
    return joined(
      [
        content.interactive?.body?.text,
        content.interactive?.action?.name,
        content.interactive?.action?.description,
        content.interactive?.action?.short_description,
      ],
      "\n",
    );
  }
  return null;
}

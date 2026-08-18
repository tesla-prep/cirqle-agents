import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

import { z } from "zod";

import type { RespondIoAssigneeConfiguration } from "./config.js";
import type {
  AssignmentChanged,
  CommunicationChannel,
  CustomerConversationEvent,
  EventPolicySnapshot,
  InboundCustomerMessage,
  OperatorMessage,
  ProviderOwner,
} from "./contracts.js";

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

const safePositiveInteger = z.number().int().positive().safe();
const providerIdentifier = z.union([z.string(), z.number()]);
const assigneeSchema = z
  .object({
    id: safePositiveInteger,
  })
  .passthrough()
  .nullable()
  .optional();
const contactSchema = z
  .object({
    id: safePositiveInteger,
    email: z.string().nullable().optional(),
    phone: z.string().nullable().optional(),
    assignee: assigneeSchema,
  })
  .passthrough();
const messageContentSchema = z
  .object({
    type: z.string().trim().min(1).max(100),
    text: z.string().optional(),
    message: z.string().optional(),
    subject: z.string().optional(),
    mId: z.string().optional(),
    references: z.array(z.string()).optional(),
    title: z.string().optional(),
    address: z.string().optional(),
    interactive: z
      .object({
        body: z
          .object({ text: z.string().optional() })
          .passthrough()
          .optional(),
        action: z
          .object({
            name: z.string().optional(),
            description: z.string().optional(),
            short_description: z.string().nullable().optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();
const messageEnvelopeSchema = z
  .object({
    messageId: safePositiveInteger,
    channelMessageId: providerIdentifier,
    contactId: safePositiveInteger,
    channelId: safePositiveInteger,
    traffic: z.enum(["incoming", "outgoing"]),
    timestamp: z.number().int().positive(),
    message: messageContentSchema,
  })
  .passthrough();
const channelSchema = z
  .object({
    id: safePositiveInteger,
    source: z.string().trim().max(100),
  })
  .passthrough();
const senderSchema = z
  .object({
    source: z.string().trim().min(1).max(100),
    userId: safePositiveInteger.optional(),
  })
  .passthrough()
  .optional();
const userSchema = z
  .object({ id: safePositiveInteger })
  .passthrough()
  .optional();
const webhookSchema = z
  .object({
    event_type: z.string().trim().min(1).max(100),
    event_id: z.string().trim().min(1).max(200),
    contact: contactSchema,
    message: messageEnvelopeSchema.optional(),
    channel: channelSchema.optional(),
    sender: senderSchema,
    user: userSchema,
    source: z.string().trim().max(100).optional(),
  })
  .passthrough();

export type WebhookNormalizationResult =
  | { status: "admitted"; event: CustomerConversationEvent }
  | {
      status: "ignored";
      reason:
        | "unsupported_event"
        | "unsupported_channel"
        | "disabled_channel"
        | "unsupported_content"
        | "non_customer_incoming"
        | "non_operator_outgoing";
    };

export class RespondIoWebhookValidationError extends Error {
  constructor(readonly code: "authentication" | "payload" | "too_large") {
    super(`Respond.io webhook validation failed: ${code}.`);
    this.name = "RespondIoWebhookValidationError";
  }
}

function safeSignatureEquals(actualBase64: string, expected: Buffer): boolean {
  let actual: Buffer;
  try {
    actual = Buffer.from(actualBase64, "base64");
  } catch {
    return false;
  }
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** @public Contract-test seam for webhook authenticity checks. */
export function verifyRespondIoWebhookSignature(
  rawBody: Buffer,
  signature: string | undefined,
  signingKey: string,
): void {
  if (!signature) throw new RespondIoWebhookValidationError("authentication");
  const expected = createHmac("sha256", signingKey).update(rawBody).digest();
  if (!safeSignatureEquals(signature, expected)) {
    throw new RespondIoWebhookValidationError("authentication");
  }
}

function providerOwner(
  assigneeId: number | null,
  assignees: RespondIoAssigneeConfiguration,
): ProviderOwner {
  if (assigneeId === null) return "unassigned";
  if (assigneeId === assignees.reception) return "reception";
  if (assigneeId === assignees.sales) return "sales";
  if (assigneeId === assignees.support) return "support";
  if (Object.values(assignees.humanByChannel).includes(assigneeId)) {
    return "human";
  }
  return "unrecognized";
}

function communicationChannel(
  source: string,
  channelId: number,
  smsChannelIds: ReadonlySet<number>,
): CommunicationChannel | null {
  if (source === "instagram") return "instagram";
  if (source === "facebook") return "messenger";
  if (
    [
      "whatsapp",
      "whatsapp_business",
      "whatsapp_cloud",
      "360dialog_whatsapp",
      "twilio_whatsapp",
      "message_bird_whatsapp",
      "nexmo_whatsapp",
    ].includes(source)
  ) {
    return "whatsapp";
  }
  if (["twilio", "message_bird", "nexmo"].includes(source)) return "sms";
  if (source === "custom_channel" && smsChannelIds.has(channelId)) return "sms";
  if (["gmail", "other_email"].includes(source)) return "email";
  return null;
}

function isoTimestamp(value: number): string {
  const milliseconds = value < 1_000_000_000_000 ? value * 1_000 : value;
  return new Date(milliseconds).toISOString();
}

function normalizedEmail(value: string | null | undefined): string | null {
  const candidate = value?.trim().toLowerCase();
  return candidate && z.email().safeParse(candidate).success ? candidate : null;
}

function normalizedPhone(value: string | null | undefined): string | null {
  const candidate = value?.replace(/[\s().-]/g, "").trim();
  return candidate && /^\+[1-9][0-9]{6,14}$/.test(candidate) ? candidate : null;
}

function boundedText(value: string, maxCharacters: number): string | null {
  const text = value.trim();
  return text.length > 0 && text.length <= maxCharacters ? text : null;
}

function messageText(
  content: z.infer<typeof messageContentSchema>,
  maxCharacters: number,
): string | null {
  if (content.type === "text" && content.text) {
    return boundedText(content.text, maxCharacters);
  }
  if (content.type === "email") {
    return boundedText(
      [content.subject, content.message].filter(Boolean).join("\n\n"),
      maxCharacters,
    );
  }
  if (content.type === "quick_reply" && content.title) {
    return boundedText(content.title, maxCharacters);
  }
  if (content.type === "location" && content.address) {
    return boundedText(content.address, maxCharacters);
  }
  if (content.type === "whatsapp_interactive") {
    return boundedText(
      [
        content.interactive?.body?.text,
        content.interactive?.action?.name,
        content.interactive?.action?.description,
        content.interactive?.action?.short_description,
      ]
        .filter((part): part is string => typeof part === "string")
        .join("\n"),
      maxCharacters,
    );
  }
  return null;
}

function hasEmoji(text: string | null): boolean {
  return text ? /\p{Extended_Pictographic}/u.test(text) : false;
}

function threadKey(
  channel: CommunicationChannel,
  contactId: number,
  channelId: number,
  message: z.infer<typeof messageEnvelopeSchema>,
): string {
  if (channel !== "email") {
    return `${channel}:${channelId}:${contactId}`;
  }
  const providerThread =
    message.message.references?.at(0) ??
    message.message.mId ??
    String(message.channelMessageId);
  return `email:${channelId}:${contactId}:${providerThread}`;
}

function eventBase(
  payload: z.infer<typeof webhookSchema>,
  options: NormalizeWebhookOptions,
) {
  const assigneeId = payload.contact.assignee?.id ?? null;
  return {
    eventId: payload.event_id,
    contactId: payload.contact.id,
    providerOwner: providerOwner(assigneeId, options.assignees),
    policy: options.policy,
  };
}

export type NormalizeWebhookOptions = {
  assignees: RespondIoAssigneeConfiguration;
  smsChannelIds: ReadonlySet<number>;
  enabledChannels: ReadonlySet<CommunicationChannel>;
  maxMessageCharacters: number;
  policy: EventPolicySnapshot;
};

/** @public Contract-test seam for provider-event normalization. */
export function normalizeRespondIoWebhook(
  value: JsonValue,
  options: NormalizeWebhookOptions,
): WebhookNormalizationResult {
  const payload = webhookSchema.parse(value);
  if (payload.event_type === "contact.assignee.updated") {
    const event: AssignmentChanged = {
      kind: "assignment_changed",
      ...eventBase(payload, options),
      occurredAt: new Date().toISOString(),
    };
    return { status: "admitted", event };
  }

  if (payload.event_type === "message.sent") {
    const message = payload.message;
    if (!message || message.traffic !== "outgoing") {
      return { status: "ignored", reason: "non_operator_outgoing" };
    }
    const operatorId = payload.user?.id ?? payload.sender?.userId;
    if (payload.sender?.source !== "user" || !operatorId) {
      return { status: "ignored", reason: "non_operator_outgoing" };
    }
    const event: OperatorMessage = {
      kind: "operator_message",
      ...eventBase(payload, options),
      occurredAt: isoTimestamp(message.timestamp),
      sourceMessageId: String(message.messageId),
      operatorId,
    };
    return { status: "admitted", event };
  }

  if (payload.event_type !== "message.received") {
    return { status: "ignored", reason: "unsupported_event" };
  }
  const message = payload.message;
  const providerChannel = payload.channel;
  if (!message || !providerChannel || message.traffic !== "incoming") {
    return { status: "ignored", reason: "non_customer_incoming" };
  }
  if (payload.sender && payload.sender.source !== "contact") {
    return { status: "ignored", reason: "non_customer_incoming" };
  }
  const channel = communicationChannel(
    providerChannel.source,
    providerChannel.id,
    options.smsChannelIds,
  );
  if (!channel) return { status: "ignored", reason: "unsupported_channel" };
  if (!options.enabledChannels.has(channel)) {
    return { status: "ignored", reason: "disabled_channel" };
  }
  const text = messageText(message.message, options.maxMessageCharacters);
  if (!text) return { status: "ignored", reason: "unsupported_content" };
  const event: InboundCustomerMessage = {
    kind: "customer_message",
    ...eventBase(payload, options),
    occurredAt: isoTimestamp(message.timestamp),
    turnId: `${payload.contact.id}:${message.messageId}`,
    sourceMessageId: String(message.messageId),
    providerChannelId: providerChannel.id,
    channel,
    threadKey: threadKey(
      channel,
      payload.contact.id,
      providerChannel.id,
      message,
    ),
    contentType: message.message.type,
    text,
    customerUsedEmoji: hasEmoji(text),
    emailReplyToMessageId: channel === "email" ? message.messageId : null,
    identifiers: {
      email: normalizedEmail(payload.contact.email),
      phone: normalizedPhone(payload.contact.phone),
      crmIdentity: null,
    },
  };
  return { status: "admitted", event };
}

async function readBody(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += bytes.length;
    if (length > maxBytes) throw new RespondIoWebhookValidationError("too_large");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

export async function readRespondIoWebhook(
  request: IncomingMessage,
  options: NormalizeWebhookOptions & {
    signingKey: string;
    maxWebhookBytes: number;
  },
): Promise<WebhookNormalizationResult> {
  const rawBody = await readBody(request, options.maxWebhookBytes);
  const signature = request.headers["x-webhook-signature"];
  verifyRespondIoWebhookSignature(
    rawBody,
    typeof signature === "string" ? signature : undefined,
    options.signingKey,
  );
  try {
    const value = JSON.parse(rawBody.toString("utf8")) as JsonValue;
    return normalizeRespondIoWebhook(value, options);
  } catch (error) {
    if (error instanceof RespondIoWebhookValidationError) throw error;
    throw new RespondIoWebhookValidationError("payload");
  }
}

import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";

import {
  normalizeRespondIoWebhook,
  RespondIoWebhookValidationError,
  verifyRespondIoWebhookSignature,
} from "../dist/respond-io-webhook.js";

const options = {
  assignees: {
    reception: 10,
    sales: 11,
    support: 12,
    humanByChannel: {
      instagram: 13,
      messenger: 14,
      whatsapp: 15,
      sms: 16,
      email: 17,
    },
  },
  smsChannelIds: new Set(),
  allowedChannelIds: new Set(),
  enabledChannels: new Set(["instagram", "messenger", "whatsapp", "sms", "email"]),
  maxMessageCharacters: 20_000,
  policy: {
    chatGenerationIdleMs: 1_800_000,
    humanTakeoverIdleMs: 1_800_000,
    receptionEnabled: true,
    salesEnabled: true,
    supportEnabled: true,
  },
};

const incoming = {
  event_type: "message.received",
  event_id: "2bfe3c89-a074-4188-98cf-909c5b07eff3",
  contact: {
    id: 1,
    phone: "+60123456789",
    email: "JohnDoe@Sample.com",
    assignee: null,
  },
  message: {
    messageId: 1726740558441000,
    channelMessageId: 123,
    contactId: 1,
    channelId: 321,
    traffic: "incoming",
    timestamp: 1726740558441,
    message: { type: "text", text: "What is the price?" },
  },
  sender: { source: "contact" },
  channel: { id: 321, source: "facebook" },
};

test("Respond.io HMAC-SHA256 base64 signature is verified over raw JSON", () => {
  const body = Buffer.from(JSON.stringify(incoming));
  const signature = createHmac("sha256", "signing-key").update(body).digest("base64");
  assert.doesNotThrow(() =>
    verifyRespondIoWebhookSignature(body, signature, "signing-key"),
  );
  assert.doesNotThrow(() =>
    verifyRespondIoWebhookSignature(body, signature, ["old-key", "signing-key"]),
  );
  assert.throws(
    () => verifyRespondIoWebhookSignature(body, signature, "wrong-key"),
    RespondIoWebhookValidationError,
  );
});

test("incoming customer payload is normalized with typed channel and actor provenance", () => {
  const result = normalizeRespondIoWebhook(incoming, options);
  assert.equal(result.status, "admitted");
  assert.equal(result.event.kind, "customer_message");
  assert.equal(result.event.channel, "messenger");
  assert.equal(result.event.providerOwner, "unassigned");
  assert.equal(result.event.identifiers.email, "johndoe@sample.com");
  assert.equal(result.event.identifiers.phone, "+60123456789");
});

test("only an explicitly user-authored outgoing event creates operator provenance", () => {
  const operator = normalizeRespondIoWebhook(
    {
      ...incoming,
      event_type: "message.sent",
      event_id: "out-1",
      message: { ...incoming.message, traffic: "outgoing" },
      sender: { source: "user", userId: 99 },
      user: { id: 99 },
      source: "User",
    },
    options,
  );
  assert.equal(operator.status, "admitted");
  assert.equal(operator.event.kind, "operator_message");

  const api = normalizeRespondIoWebhook(
    {
      ...incoming,
      event_type: "message.sent",
      event_id: "out-2",
      message: { ...incoming.message, traffic: "outgoing" },
      sender: { source: "api" },
      source: "API",
    },
    options,
  );
  assert.deepEqual(api, {
    status: "ignored",
    reason: "non_operator_outgoing",
  });
});

test("unsupported customer channels are ignored", () => {
  const result = normalizeRespondIoWebhook(
    { ...incoming, channel: { id: 321, source: "telegram" } },
    options,
  );
  assert.deepEqual(result, {
    status: "ignored",
    reason: "unsupported_channel",
  });
});

test("an allowlist keeps every channel outside it out of scope", () => {
  // Piloting on one test inbox must not put the production inbox in scope,
  // even though both are the same enabled channel type.
  const piloted = { ...options, allowedChannelIds: new Set([544301]) };

  const production = normalizeRespondIoWebhook(
    {
      ...incoming,
      message: { ...incoming.message, channelId: 527403 },
      channel: { id: 527403, source: "gmail" },
    },
    piloted,
  );
  assert.deepEqual(production, {
    status: "ignored",
    reason: "channel_not_allowlisted",
  });

  const operator = normalizeRespondIoWebhook(
    {
      ...incoming,
      event_type: "message.sent",
      event_id: "out-production",
      message: {
        ...incoming.message,
        channelId: 527403,
        traffic: "outgoing",
      },
      sender: { source: "user", userId: 99 },
      user: { id: 99 },
      channel: { id: 527403, source: "gmail" },
    },
    piloted,
  );
  assert.deepEqual(operator, {
    status: "ignored",
    reason: "channel_not_allowlisted",
  });

  const pilot = normalizeRespondIoWebhook(
    {
      ...incoming,
      message: { ...incoming.message, channelId: 544301 },
      channel: { id: 544301, source: "gmail" },
    },
    piloted,
  );
  assert.equal(pilot.status, "admitted");
  assert.equal(pilot.event.providerChannelId, 544301);
});

test("an empty allowlist leaves every enabled channel in scope", () => {
  const result = normalizeRespondIoWebhook(
    {
      ...incoming,
      message: { ...incoming.message, channelId: 527403 },
      channel: { id: 527403, source: "gmail" },
    },
    options,
  );
  assert.equal(result.status, "admitted");
  assert.equal(result.event.providerChannelId, 527403);
});

test("unsupported non-text content never enters Reception reasoning", () => {
  const result = normalizeRespondIoWebhook(
    {
      ...incoming,
      message: {
        ...incoming.message,
        message: {
          type: "attachment",
          attachment: { type: "image", url: "https://example.com/image.png" },
        },
      },
    },
    options,
  );
  assert.deepEqual(result, {
    status: "ignored",
    reason: "unsupported_content",
  });
});

test("email replies retain the root provider thread", () => {
  const result = normalizeRespondIoWebhook(
    {
      ...incoming,
      event_id: "email-1",
      message: {
        ...incoming.message,
        channelMessageId: "provider-email-3",
        message: {
          type: "email",
          subject: "Re: Course access",
          message: "I still cannot sign in.",
          mId: "provider-email-3",
          references: ["provider-email-root", "provider-email-2"],
        },
      },
      channel: { id: 321, source: "gmail" },
    },
    options,
  );
  assert.equal(result.status, "admitted");
  assert.equal(result.event.kind, "customer_message");
  assert.equal(result.event.channel, "email");
  assert.equal(result.event.threadKey, "email:321:1:provider-email-root");
  assert.equal(result.event.emailReplyToMessageId, incoming.message.messageId);
});

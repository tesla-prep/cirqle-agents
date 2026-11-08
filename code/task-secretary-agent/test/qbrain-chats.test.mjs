import assert from "node:assert/strict";
import test from "node:test";

import { QBrainChats } from "../dist/qbrain-chats.js";
import { createTaskSecretaryActivities } from "../dist/temporal/activities.js";

const page = { sourceId: "tg-big", slug: "telegram/chat_neg_1001/2026-07-28", updatedAt: "2026-11-01T12:00:00Z" };

function chatsAnswering(answer) {
  const calls = [];
  const chats = new QBrainChats("https://brain.example.test", {});
  chats.client = {
    async callTool({ name, arguments: args }) {
      calls.push({ name, args });
      return { content: [{ type: "text", text: JSON.stringify(answer(args)) }] };
    },
  };
  return { chats, calls };
}

const windows = [
  { text: "# Day\n\n## Chat Metadata\n\n- Chat id: `-1001`\n", byte_start: 0, byte_end: 40 },
  { text: "- Chat date: `2026-07-28`\n\n## Message Timeline\n", byte_start: 40, byte_end: 90 },
  { text: "\n### 10:00:00Z - Andrey\n\n- Message id: `7`\n\n> Лиза, подготовь разбор\n", byte_start: 90, byte_end: 160 },
];

function windowAnswer(args) {
  const index = args.cursor ? Number(args.cursor.slice(1)) : 0;
  return {
    slug: page.slug,
    body: "outline",
    view: "read",
    size: { total_bytes: 160, total_lines: 12 },
    window: windows[index],
    truncated: true,
    ...(index + 1 < windows.length ? { next_cursor: `c${index + 1}` } : {}),
  };
}

test("a page too large to come whole is read window by window along next_cursor", async () => {
  const { chats, calls } = chatsAnswering(windowAnswer);
  const markdown = await chats.readChatDay(page);
  assert.equal(markdown, windows.map(window => window.text).join(""));
  assert.deepEqual(
    calls.map(call => call.args),
    [
      { slug: page.slug, source_id: page.sourceId },
      { slug: page.slug, source_id: page.sourceId, cursor: "c1" },
      { slug: page.slug, source_id: page.sourceId, cursor: "c2" },
    ],
  );
});

test("a small page still comes whole in one call", async () => {
  const { chats, calls } = chatsAnswering(() => ({ slug: page.slug, compiled_truth: "# Day" }));
  assert.equal(await chats.readChatDay(page), "# Day");
  assert.equal(calls.length, 1);
});

test("a page that cannot be read is skipped with a warning and the scan goes on", async t => {
  const warnings = t.mock.method(console, "warn", () => {});
  const { chats } = chatsAnswering(args =>
    args.slug === page.slug ? { slug: page.slug, body: "none", size: { total_bytes: 160 } } : windowAnswer(args),
  );
  assert.equal(await chats.readChatDay(page), undefined);
  assert.equal(warnings.mock.callCount(), 1);
  const other = { sourceId: "tg-other", slug: "telegram/chat_neg_1001/2026-07-29", updatedAt: "2026-11-01T12:00:01Z" };
  const read = [];
  const activities = createTaskSecretaryActivities({
    qbrain: {
      async listChatDaysUpdatedAfter() { return [page, other]; },
      readChatDay: chatDay => chats.readChatDay(chatDay),
    },
    extractor: {
      async extract(day, fresh) {
        read.push(...fresh.map(message => message.text));
        return [];
      },
    },
    plan: { async listOpenTasks() { return []; } },
    telegram: {},
    reviewerTelegramUserId: 1,
    timeZone: "UTC",
  });
  const result = await activities.scanChatsForTasks({
    cursor: { startedAt: "2026-07-28T09:00:00.000Z", updatedAfter: "2026-11-01T09:00:00.000Z", updatedAfterSlug: "", lastMessageIdByChat: {}, waitingMediaByChat: {} },
    knownTasks: [], team: [], pastDecisions: [],
  });
  assert.deepEqual(read, ["Лиза, подготовь разбор"]);
  assert.equal(result.cursor.updatedAfterSlug, other.slug);
  assert.deepEqual(result.cursor.lastMessageIdByChat, { "-1001": 7 });
});

import assert from "node:assert/strict";
import test from "node:test";

import { routingExamples } from "../dist/decision-journal.js";
import { weeklySummary } from "../dist/weekly-summary.js";
import { TaskRouter } from "../dist/task-routing.js";
import {
  TaskSecretary,
  initialTaskSecretaryState,
  restoreTaskSecretaryState,
} from "../dist/task-secretary.js";
import { createTaskSecretaryActivities } from "../dist/temporal/activities.js";

const START = Date.parse("2026-11-08T00:00:00.000Z");
const HOUR = 60 * 60 * 1_000;
const ANDREY = 1;
const ALINA = { telegramUserId: 20, name: "Алина Гарипова", username: "alina" };
const YURA = { telegramUserId: 30, name: "Юрий", username: null };
const reviewer = { telegramUserId: ANDREY, isReviewer: true };
const as = person => ({ telegramUserId: person.telegramUserId, isReviewer: false });

function draft(title, picked) {
  return {
    proposalKey: `-100/${title}`,
    chatId: "-100",
    chatTitle: "Work",
    messageId: 1,
    messageLink: null,
    sentAt: "2026-11-08T00:00:00.000Z",
    author: "Andrey",
    quote: title,
    title,
    summary: title,
    assignee: null,
    dueDate: null,
    ...(picked === undefined ? {} : { routing: { picked, reason: "так написано" } }),
  };
}

function fakeActivities() {
  const calls = { scans: [], sent: [], created: [], joinRequests: [], joinOutcomes: [], summaries: [] };
  const messageIds = new Map();
  return {
    calls,
    drafts: [],
    async scanChatsForTasks(input) {
      calls.scans.push(structuredClone(input));
      const drafts = this.drafts;
      this.drafts = [];
      return { cursor: input.cursor, drafts };
    },
    async sendTaskProposalCard(proposal, canForward) {
      const to = proposal.recipientTelegramUserId ?? ANDREY;
      const id = (messageIds.get(to) ?? 0) + 1;
      messageIds.set(to, id);
      calls.sent.push({ to, title: proposal.title, note: proposal.note ?? null, canForward, id });
      return id;
    },
    async createPlanIssue(proposal) {
      calls.created.push(proposal.proposalKey);
      calls.assignees = [...(calls.assignees ?? []), proposal.assignee];
      return { identifier: "TASK-9", url: "https://plan.example.test/7/issue/TASK-9" };
    },
    async sendJoinRequest(person) {
      calls.joinRequests.push(person.telegramUserId);
    },
    async sendJoinOutcome(input) {
      calls.joinOutcomes.push(input);
    },
    async sendWeeklySummary(input) {
      calls.summaries.push(structuredClone(input));
    },
  };
}

function secretary(state = initialTaskSecretaryState(START)) {
  const activities = fakeActivities();
  const clock = { now: START };
  const agent = new TaskSecretary(state, activities, () => {}, () => clock.now);
  return { agent, activities, clock };
}

async function addMember(agent, person) {
  assert.equal((await agent.requestJoin(person)).kind, "requested");
  assert.equal((await agent.decideJoin({ telegramUserId: person.telegramUserId, approve: true })).kind, "added");
}

const lastCard = (activities, to) => activities.calls.sent.filter(card => card.to === to).at(-1);

test("while nobody else is on the list, every card goes to the reviewer and works as before", async () => {
  const { agent, activities } = secretary();
  activities.drafts = [draft("Подготовить разбор"), draft("Обновить сайт")];
  await agent.scan();
  assert.deepEqual(activities.calls.scans[0].team, []);
  assert.deepEqual(
    activities.calls.sent.map(card => [card.to, card.title, card.canForward]),
    [[ANDREY, "Подготовить разбор", false], [ANDREY, "Обновить сайт", false]],
  );
  const [first, second] = agent.state.pending;
  assert.equal((await agent.decide({ ...reviewer, telegramMessageId: first.telegramMessageId, decision: "approve" })).kind, "created");
  assert.equal((await agent.decide({ ...reviewer, telegramMessageId: second.telegramMessageId, decision: "reject" })).kind, "rejected");
  assert.deepEqual(activities.calls.created, [first.proposalKey]);
  assert.equal(agent.state.pending.length, 0);
});

test("the scan activity does not call the router while the list is empty", async () => {
  const activities = createTaskSecretaryActivities({
    qbrain: {
      async listChatDaysUpdatedAfter() {
        return [{ sourceId: "tg-work", slug: "chats/work/2026-11-08", updatedAt: "2026-11-08T12:00:00Z" }];
      },
      async readChatDay() {
        return chatDay("Алина, подготовь разбор");
      },
    },
    extractor: { async extract() { return [draft("Подготовить разбор")]; } },
    router: { async route() { throw new Error("router must not be called"); } },
    plan: { async listOpenTasks() { return []; } },
    telegram: { async getChat() { throw new Error("getChat must not be called"); } },
    reviewerTelegramUserId: ANDREY,
    timeZone: "UTC",
  });
  const result = await activities.scanChatsForTasks({ cursor: cursor(), knownTasks: [], team: [], pastDecisions: [] });
  assert.equal(result.drafts.length, 1);
  assert.equal(result.drafts[0].routing, undefined);
});

test("a weekly summary with no routed tasks is not sent", () => {
  const records = [{ proposalKey: "k", title: "t", chatTitle: "Work", routing: null, by: ANDREY, decision: "approve", forwardedTo: null, at: "2026-11-08T01:00:00.000Z" }];
  assert.equal(weeklySummary(records, [], { from: "2026-11-01T00:00:00Z", to: "2026-11-08T00:00:00Z" }, "UTC", []), null);
});

test("Start puts a person on the list only after the reviewer says yes", async () => {
  const { agent, activities } = secretary();
  assert.equal((await agent.requestJoin(ALINA)).kind, "requested");
  assert.equal((await agent.requestJoin(ALINA)).kind, "waiting");
  assert.deepEqual(activities.calls.joinRequests, [ALINA.telegramUserId]);
  assert.deepEqual(agent.members(), []);

  activities.drafts = [draft("Подготовить разбор", ALINA.telegramUserId)];
  await agent.scan();
  assert.equal(lastCard(activities, ANDREY).title, "Подготовить разбор");
  assert.equal(lastCard(activities, ALINA.telegramUserId), undefined);

  assert.equal((await agent.decideJoin({ telegramUserId: ALINA.telegramUserId, approve: true })).kind, "added");
  assert.deepEqual(agent.members(), [ALINA]);
  assert.equal((await agent.requestJoin(ALINA)).kind, "member");
  assert.equal((await agent.decideJoin({ telegramUserId: ALINA.telegramUserId, approve: false })).kind, "missing");
});

test("a declined person gets nothing and a new Start does not ask the reviewer again", async () => {
  const { agent, activities } = secretary();
  await agent.requestJoin(YURA);
  assert.equal((await agent.decideJoin({ telegramUserId: YURA.telegramUserId, approve: false })).kind, "declined");
  assert.equal((await agent.requestJoin(YURA)).kind, "denied");
  assert.deepEqual(activities.calls.joinRequests, [YURA.telegramUserId]);
  activities.drafts = [draft("Обновить сайт", YURA.telegramUserId)];
  await agent.scan();
  assert.deepEqual(activities.calls.sent.map(card => card.to), [ANDREY]);
  const [card] = agent.state.pending;
  assert.equal((await agent.decide({ ...as(YURA), telegramMessageId: card.telegramMessageId, decision: "approve" })).kind, "denied");
});

test("a failed join request is not stored, so the next Start asks again", async () => {
  const { agent, activities } = secretary();
  activities.sendJoinRequest = async () => { throw new Error("Telegram is down"); };
  assert.equal((await agent.requestJoin(ALINA)).kind, "failed");
  assert.deepEqual(agent.state.team, []);
});

test("a task picked for a member goes to that member only, and unsure or unknown picks go to the reviewer", async () => {
  const { agent, activities } = secretary();
  await addMember(agent, ALINA);
  activities.drafts = [
    draft("Подготовить разбор", ALINA.telegramUserId),
    draft("Позвонить юристу", null),
    draft("Заказать доску", 999),
  ];
  await agent.scan();
  assert.deepEqual(
    activities.calls.sent.map(card => [card.to, card.title, card.canForward]),
    [
      [ALINA.telegramUserId, "Подготовить разбор", false],
      [ANDREY, "Позвонить юристу", true],
      [ANDREY, "Заказать доску", true],
    ],
  );
  assert.deepEqual(activities.calls.scans[0].team, [ALINA]);
});

test("Не моё from a member returns the card to the reviewer with a note, and is logged", async () => {
  const { agent, activities } = secretary();
  await addMember(agent, ALINA);
  activities.drafts = [draft("Подготовить разбор", ALINA.telegramUserId)];
  await agent.scan();
  const card = lastCard(activities, ALINA.telegramUserId);
  assert.equal((await agent.decide({ ...reviewer, telegramMessageId: card.id, decision: "not_mine" })).kind, "denied");
  assert.equal((await agent.decide({ ...as(ALINA), telegramMessageId: card.id, decision: "not_mine" })).kind, "returned");
  assert.deepEqual(lastCard(activities, ANDREY), { to: ANDREY, title: "Подготовить разбор", note: "Алина Гарипова: не моё", canForward: true, id: 1 });
  assert.deepEqual(agent.state.pending.map(pending => pending.recipientTelegramUserId), [undefined]);
  assert.deepEqual(
    agent.state.journal.map(record => [record.by, record.decision, record.routing.picked]),
    [[ALINA.telegramUserId, "not_mine", ALINA.telegramUserId]],
  );
  assert.equal((await agent.decide({ ...as(ALINA), telegramMessageId: card.id, decision: "approve" })).kind, "missing");
});

test("the reviewer forwards an unsure card to a member, who then decides it", async () => {
  const { agent, activities } = secretary();
  await addMember(agent, ALINA);
  await addMember(agent, YURA);
  activities.drafts = [draft("Позвонить юристу", null)];
  await agent.scan();
  const card = lastCard(activities, ANDREY);
  assert.equal((await agent.decide({ ...as(ALINA), telegramMessageId: card.id, decision: "forward", forwardTo: YURA.telegramUserId })).kind, "denied");
  assert.equal((await agent.decide({ ...reviewer, telegramMessageId: card.id, decision: "forward", forwardTo: 999 })).kind, "denied");
  const forwarded = await agent.decide({ ...reviewer, telegramMessageId: card.id, decision: "forward", forwardTo: YURA.telegramUserId });
  assert.deepEqual(forwarded, { kind: "forwarded", to: "Юрий" });
  const yuraCard = lastCard(activities, YURA.telegramUserId);
  assert.deepEqual([yuraCard.title, yuraCard.note], ["Позвонить юристу", "Переслано вам на разбор"]);
  assert.equal(lastCard(activities, ALINA.telegramUserId), undefined);
  assert.equal(agent.state.pending.length, 1);
  assert.equal((await agent.decide({ ...as(YURA), telegramMessageId: yuraCard.id, decision: "approve" })).kind, "created");
  assert.deepEqual(
    agent.state.journal.map(record => [record.by, record.decision, record.forwardedTo]),
    [[ANDREY, "forward", YURA.telegramUserId], [YURA.telegramUserId, "approve", null]],
  );
});

test("a card is looked up by its own chat, so equal message ids in two chats do not mix", async () => {
  const { agent, activities } = secretary();
  await addMember(agent, ALINA);
  activities.drafts = [draft("Для Алины", ALINA.telegramUserId), draft("Для Андрея", null)];
  await agent.scan();
  assert.deepEqual(activities.calls.sent.map(card => card.id), [1, 1]);
  assert.equal((await agent.decide({ ...reviewer, telegramMessageId: 1, decision: "approve" })).kind, "created");
  assert.deepEqual(agent.state.pending.map(pending => pending.title), ["Для Алины"]);
});

test("the weekly summary goes out once a week with that week's records", async () => {
  const { agent, activities, clock } = secretary();
  await addMember(agent, ALINA);
  activities.drafts = [draft("Подготовить разбор", ALINA.telegramUserId)];
  await agent.scan();
  await agent.decide({ ...as(ALINA), telegramMessageId: lastCard(activities, ALINA.telegramUserId).id, decision: "approve" });
  clock.now = START + 6 * 24 * HOUR;
  await agent.scan();
  assert.deepEqual(activities.calls.summaries, []);
  clock.now = START + 7 * 24 * HOUR;
  await agent.scan();
  assert.equal(activities.calls.summaries.length, 1);
  const [summary] = activities.calls.summaries;
  assert.deepEqual(summary.records.map(record => record.decision), ["approve"]);
  assert.deepEqual([summary.from, summary.to], [new Date(START).toISOString(), new Date(clock.now).toISOString()]);
  await agent.scan();
  assert.equal(activities.calls.summaries.length, 1);
});

test("the summary counts a guess as right only when the picked person answered it", () => {
  const record = (proposalKey, picked, by, decision, forwardedTo = null) => ({
    proposalKey, title: proposalKey, chatTitle: "Work",
    routing: { picked, reason: "r" }, by, decision, forwardedTo, at: "2026-11-08T01:00:00.000Z",
  });
  const people = [{ telegramUserId: ANDREY, name: "Андрей", username: "aa_drdr" }, ALINA, YURA];
  const text = weeklySummary(
    [
      record("a", ALINA.telegramUserId, ALINA.telegramUserId, "approve"),
      record("b", ALINA.telegramUserId, ALINA.telegramUserId, "not_mine"),
      record("b", ALINA.telegramUserId, ANDREY, "forward", YURA.telegramUserId),
      record("c", ANDREY, ANDREY, "reject"),
      record("d", null, ANDREY, "forward", YURA.telegramUserId),
    ],
    people,
    { from: "2026-11-01T00:00:00.000Z", to: "2026-11-08T00:00:00.000Z" },
    "UTC",
    [],
  );
  assert.equal(
    text,
    [
      "<b>Разбор задач за неделю</b> (1 ноября – 8 ноября)",
      "Задач с выбором человека: 4, из них «не уверен»: 1 (25%).",
      "Бот угадал человека: 2 из 3 (67%).",
      "• Алина Гарипова — 1 из 2",
      "• Андрей — 1 из 1",
      "",
      "Ошибки:",
      "• «b» — бот выбрал: Алина Гарипова, «не моё»",
    ].join("\n"),
  );
});

test("examples for the model are the latest routed decisions, with names instead of ids", () => {
  const people = [{ telegramUserId: ANDREY, name: "Андрей", username: null }, ALINA];
  const records = [
    { proposalKey: "x", title: "старое", chatTitle: "Work", routing: null, by: ANDREY, decision: "approve", forwardedTo: null, at: "t" },
    { proposalKey: "y", title: "Разбор", chatTitle: "Work", routing: { picked: null, reason: "r" }, by: ANDREY, decision: "forward", forwardedTo: ALINA.telegramUserId, at: "t" },
  ];
  assert.deepEqual(routingExamples(records, people), [
    { task: "Разбор", chat: "Work", botPicked: "unsure", decidedBy: "Андрей", decision: "forward", forwardedTo: "Алина Гарипова" },
  ]);
});

test("the journal keeps the latest 1000 decisions", async () => {
  const { agent, activities } = secretary();
  activities.drafts = Array.from({ length: 1_005 }, (_, index) => draft(`Задача ${index}`));
  await agent.scan();
  for (const pending of [...agent.state.pending]) {
    await agent.decide({ ...reviewer, telegramMessageId: pending.telegramMessageId, decision: "reject" });
  }
  assert.equal(agent.state.journal.length, 1_000);
  assert.equal(agent.state.journal[0].title, "Задача 5");
});

test("state from the running workflow keeps working: old cards belong to the reviewer", async () => {
  const legacy = initialTaskSecretaryState(START);
  delete legacy.team;
  delete legacy.journal;
  delete legacy.summarySentAt;
  legacy.pending = [{ ...draft("Старая карточка"), telegramMessageId: 281 }];
  const { agent } = secretary(restoreTaskSecretaryState(legacy, START));
  assert.deepEqual(agent.state.team, []);
  assert.equal((await agent.decide({ telegramUserId: 483028898, isReviewer: false, telegramMessageId: 281, decision: "approve" })).kind, "denied");
  assert.equal((await agent.decide({ ...reviewer, telegramMessageId: 281, decision: "approve" })).kind, "created");
});

test("the scan activity routes each task among the reviewer and the members", async () => {
  const routed = [];
  const activities = createTaskSecretaryActivities({
    qbrain: {
      async listChatDaysUpdatedAfter() {
        return [{ sourceId: "tg-work", slug: "chats/work/2026-11-08", updatedAt: "2026-11-08T12:00:00Z" }];
      },
      async readChatDay() {
        return chatDay("Алина, подготовь разбор");
      },
    },
    extractor: { async extract() { return [draft("Подготовить разбор")]; } },
    router: {
      async route(day, task, people, examples) {
        routed.push({ chat: day.chatTitle, task: task.title, people, examples });
        return { picked: ALINA.telegramUserId, reason: "Андрей пишет «Алина, подготовь»" };
      },
    },
    plan: { async listOpenTasks() { return []; } },
    telegram: { async getChat(id) { return { id, type: "private", first_name: "Andrey", last_name: "D", username: "aa_drdr" }; } },
    reviewerTelegramUserId: ANDREY,
    timeZone: "UTC",
  });
  const pastDecisions = [{ proposalKey: "y", title: "Разбор", chatTitle: "Work", routing: { picked: ALINA.telegramUserId, reason: "r" }, by: ALINA.telegramUserId, decision: "approve", forwardedTo: null, at: "t" }];
  const result = await activities.scanChatsForTasks({ cursor: cursor(), knownTasks: [], team: [ALINA], pastDecisions });
  assert.deepEqual(routed[0].people, [{ telegramUserId: ANDREY, name: "Andrey D", username: "aa_drdr" }, ALINA]);
  assert.equal(routed[0].examples[0].decidedBy, "Алина Гарипова");
  assert.deepEqual(result.drafts[0].routing, { picked: ALINA.telegramUserId, reason: "Андрей пишет «Алина, подготовь»" });
});

test("the router never returns a person outside the list", async () => {
  const answer = telegramUserId => ({
    fetch: async () => new Response(JSON.stringify({ output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify({ telegramUserId, reason: " причина " }) }] }] })),
  });
  const day = { chatId: "-100", chatTitle: "Work", chatType: "supergroup", messages: [] };
  const people = [ALINA];
  assert.deepEqual(await new TaskRouter("https://brain.example.test", answer(999)).route(day, draft("t"), people, []), { picked: null, reason: "причина" });
  assert.deepEqual(await new TaskRouter("https://brain.example.test", answer(ALINA.telegramUserId)).route(day, draft("t"), people, []), { picked: ALINA.telegramUserId, reason: "причина" });
});

test("a failed or broken routing answer sends the card to the reviewer instead of failing the scan", async () => {
  const day = { chatId: "-100", chatTitle: "Work", chatType: "supergroup", messages: [] };
  const failing = [
    { fetch: async () => new Response("rate limited", { status: 429 }) },
    { fetch: async () => new Response(JSON.stringify({ output: [{ type: "message", content: [{ type: "output_text", text: "not json" }] }] })) },
    { fetch: async () => { throw new Error("network down"); } },
  ];
  for (const credentials of failing) {
    assert.deepEqual(
      await new TaskRouter("https://brain.example.test", credentials).route(day, draft("t"), [ALINA], []),
      { picked: null, reason: "Не удалось определить исполнителя." },
    );
  }
});

test("a card nobody answers stays with the member and is listed in the weekly summary", async () => {
  const { agent, activities, clock } = secretary();
  await addMember(agent, ALINA);
  await addMember(agent, YURA);
  activities.drafts = [
    draft("Заказать стикеры", ALINA.telegramUserId),
    draft("Прислать чертежи", YURA.telegramUserId),
    draft("Заказать шторы", ALINA.telegramUserId),
  ];
  await agent.scan();
  await agent.decide({ ...as(YURA), telegramMessageId: lastCard(activities, YURA.telegramUserId).id, decision: "approve" });
  clock.now = START + 6 * 24 * HOUR + 23 * HOUR;
  activities.drafts = [draft("Свежая задача", ALINA.telegramUserId)];
  await agent.scan();
  clock.now = START + 7 * 24 * HOUR;
  await agent.scan();
  assert.deepEqual(activities.calls.sent.map(card => card.to), [ALINA.telegramUserId, YURA.telegramUserId, ALINA.telegramUserId, ALINA.telegramUserId]);
  assert.deepEqual(agent.state.pending.map(pending => pending.title), ["Заказать стикеры", "Заказать шторы", "Свежая задача"]);
  assert.deepEqual(agent.state.journal.map(record => record.decision), ["approve"]);
  assert.deepEqual(activities.calls.summaries[0].unanswered, [
    { telegramUserId: ALINA.telegramUserId, title: "Заказать стикеры" },
    { telegramUserId: ALINA.telegramUserId, title: "Заказать шторы" },
  ]);
});

test("the summary lists unanswered cards per person, and goes out even when nothing was routed", () => {
  const people = [{ telegramUserId: ANDREY, name: "Андрей", username: null }, ALINA, YURA];
  const text = weeklySummary(
    [],
    people,
    { from: "2026-11-01T00:00:00.000Z", to: "2026-11-08T00:00:00.000Z" },
    "UTC",
    [
      { telegramUserId: ALINA.telegramUserId, title: "Заказать стикеры" },
      { telegramUserId: YURA.telegramUserId, title: "Прислать <чертежи>" },
      { telegramUserId: ALINA.telegramUserId, title: "Заказать шторы" },
    ],
  );
  assert.equal(
    text,
    [
      "<b>Разбор задач за неделю</b> (1 ноября – 8 ноября)",
      "",
      "Без ответа больше суток: 3",
      "• Алина Гарипова — 2: «Заказать стикеры», «Заказать шторы»",
      "• Юрий — 1: «Прислать &lt;чертежи&gt;»",
    ].join("\n"),
  );
});

test("the person hears the reviewer's answer, and a failed message does not undo it", async () => {
  const { agent, activities } = secretary();
  await agent.requestJoin(ALINA);
  await agent.requestJoin(YURA);
  assert.equal((await agent.decideJoin({ telegramUserId: ALINA.telegramUserId, approve: true })).kind, "added");
  assert.equal((await agent.decideJoin({ telegramUserId: YURA.telegramUserId, approve: false })).kind, "declined");
  assert.deepEqual(activities.calls.joinOutcomes, [
    { telegramUserId: ALINA.telegramUserId, added: true },
    { telegramUserId: YURA.telegramUserId, added: false },
  ]);

  const failing = secretary();
  failing.activities.sendJoinOutcome = async () => { throw new Error("Forbidden: bot was blocked by the user"); };
  await failing.agent.requestJoin(ALINA);
  await failing.agent.requestJoin(YURA);
  assert.equal((await failing.agent.decideJoin({ telegramUserId: ALINA.telegramUserId, approve: true })).kind, "added");
  assert.equal((await failing.agent.decideJoin({ telegramUserId: YURA.telegramUserId, approve: false })).kind, "declined");
  assert.deepEqual(failing.agent.members(), [ALINA]);
  assert.deepEqual(failing.agent.state.team.map(person => person.status), ["member", "denied"]);
});

test("a forwarded card approved by the member is created on that member, a returned one approved by the reviewer is not", async () => {
  const { agent, activities } = secretary();
  await addMember(agent, { telegramUserId: ANDREY, name: "Андрей", username: null });
  await addMember(agent, ALINA);
  await addMember(agent, YURA);
  activities.drafts = [
    { ...draft("Позвонить юристу", null), assignee: "Андрей" },
    { ...draft("Заказать стикеры", ALINA.telegramUserId), assignee: "Алина" },
    { ...draft("Купить бумагу", ALINA.telegramUserId), assignee: "Алина" },
  ];
  await agent.scan();
  const unsure = activities.calls.sent.find(card => card.title === "Позвонить юристу");
  await agent.decide({ ...reviewer, telegramMessageId: unsure.id, decision: "forward", forwardTo: YURA.telegramUserId });
  const yuraCard = lastCard(activities, YURA.telegramUserId);
  assert.equal((await agent.decide({ ...as(YURA), telegramMessageId: yuraCard.id, decision: "approve" })).kind, "created");

  const paper = activities.calls.sent.find(card => card.title === "Купить бумагу");
  assert.equal((await agent.decide({ ...as(ALINA), telegramMessageId: paper.id, decision: "approve" })).kind, "created");

  const alinaCard = activities.calls.sent.find(card => card.title === "Заказать стикеры");
  await agent.decide({ ...as(ALINA), telegramMessageId: alinaCard.id, decision: "not_mine" });
  const returned = lastCard(activities, ANDREY);
  assert.equal((await agent.decide({ ...reviewer, telegramMessageId: returned.id, decision: "approve" })).kind, "created");

  assert.deepEqual(activities.calls.assignees, ["Юрий", "Алина", "Алина"]);
  assert.deepEqual(
    agent.state.journal.map(record => [record.title, record.by, record.decision, record.forwardedTo]),
    [
      ["Позвонить юристу", ANDREY, "forward", YURA.telegramUserId],
      ["Позвонить юристу", YURA.telegramUserId, "approve", null],
      ["Купить бумагу", ALINA.telegramUserId, "approve", null],
      ["Заказать стикеры", ALINA.telegramUserId, "not_mine", null],
      ["Заказать стикеры", ANDREY, "approve", null],
    ],
  );
});

function cursor() {
  return { startedAt: "2026-11-08T00:00:00.000Z", updatedAfter: "2026-11-08T00:00:00.000Z", updatedAfterSlug: "", lastMessageIdByChat: {}, waitingMediaByChat: {} };
}

function chatDay(text) {
  return `# Telegram: Work / 2026-11-08

## Chat Metadata

- Chat id: \`-1001\`
- Chat title: Work
- Chat type: supergroup
- Chat date: \`2026-11-08\`

## Message Timeline

### 10:00:00Z - Andrey

- Message id: \`10\`

> ${text}
`;
}

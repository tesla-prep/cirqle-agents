import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

import { PlanBoard } from "../dist/plan-board.js";

const configuration = {
  apiUrl: "https://plan-api.example.test",
  webUrl: "https://plan.example.test",
  apiKey: "test-key",
  projectKey: "7.TASK",
};

const realFetch = globalThis.fetch;
let created;
let members;
let board;

function json(body) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function fakePlan(url, init) {
  const { pathname, searchParams } = new URL(url);
  if (pathname === "/projects/7.TASK") {
    return json({
      project: { teamRef: "7" },
      columns: [
        { id: 20, stateType: "backlog" },
        { id: 23, stateType: "completed" },
      ],
      assignees: [
        { userId: "agent-1", name: "Secretary", username: "secretary", kind: "agent" },
        ...members,
      ],
    });
  }
  if (pathname === "/projects/7.TASK/issues" && !init?.method) {
    return json(board.map(({ description, ...issue }) => issue));
  }
  const issue = /^\/issues\/(\d+)$/.exec(pathname);
  if (issue) return json(board.find(card => card.id === Number(issue[1])));
  if (pathname === "/projects/7.TASK/issues/search") {
    const q = searchParams.get("q").toLowerCase();
    return json(created.filter(issue => issue.description.toLowerCase().includes(q)));
  }
  if (pathname === "/projects/7.TASK/issues" && init?.method === "POST") {
    const body = JSON.parse(init.body);
    const issue = { ...body, identifier: `TASK-${created.length + 1}` };
    created.push(issue);
    return json(issue);
  }
  throw new Error(`unexpected request ${pathname}`);
}

const liza = { userId: "user-liza", name: "Лиза Петрова", username: "liza_p", kind: "member" };

beforeEach(() => {
  created = [];
  members = [liza];
  board = [];
  globalThis.fetch = async (url, init) => fakePlan(url, init);
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

function proposal(overrides) {
  return {
    proposalKey: "-1003504975912/494/1",
    chatId: "-1003504975912",
    chatTitle: "Tesla - Задачи по IT",
    messageId: 494,
    messageLink: "https://t.me/c/3504975912/494",
    sentAt: "2026-10-29T09:37:59.000Z",
    author: "Aleksandra Lukasik",
    quote: "Лиза, подготовь разбор. Юра, обнови сайт",
    title: "Подготовить разбор",
    summary: "Лиза готовит разбор.",
    assignee: "Лиза",
    dueDate: null,
    ...overrides,
  };
}

test("two tasks from one message become two cards, and a repeated Approve returns the same card", async () => {
  const board = await PlanBoard.open(configuration);
  const first = await board.createIssue(proposal({}));
  const second = await board.createIssue(
    proposal({ proposalKey: "-1003504975912/494/2", title: "Обновить сайт", assignee: "Юра" }),
  );
  const repeated = await board.createIssue(proposal({}));
  assert.equal(created.length, 2);
  assert.notEqual(first.identifier, second.identifier);
  assert.deepEqual(repeated, first);
  assert.equal(first.url, "https://plan.example.test/7/issue/TASK-1");
});

test("a board member named in the chat is assigned, and the description does not repeat the name", async () => {
  const board = await PlanBoard.open(configuration);
  await board.createIssue(proposal({}));
  await board.createIssue(proposal({ proposalKey: "c/1/1", assignee: "@liza_p" }));
  assert.deepEqual(
    created.map(issue => issue.assigneeUserId),
    ["user-liza", "user-liza"],
  );
  assert.doesNotMatch(created[0].description, /Исполнитель:/);
});

test("the assignee follows the board members at the moment of Approve", async () => {
  members = [];
  const board = await PlanBoard.open(configuration);
  members = [liza];
  await board.createIssue(proposal({}));
  members = [];
  await board.createIssue(proposal({ proposalKey: "c/4/1" }));
  assert.deepEqual(
    created.map(issue => issue.assigneeUserId),
    ["user-liza", null],
  );
  assert.match(created[1].description, /^Исполнитель: Лиза$/m);
});

test("a person who is not a board member stays only in the description", async () => {
  const board = await PlanBoard.open(configuration);
  await board.createIssue(proposal({ assignee: "Юра" }));
  await board.createIssue(proposal({ proposalKey: "c/2/1", assignee: "Secretary" }));
  await board.createIssue(proposal({ proposalKey: "c/3/1", assignee: null }));
  assert.deepEqual(
    created.map(issue => issue.assigneeUserId),
    [null, null, null],
  );
  assert.match(created[0].description, /^Исполнитель: Юра$/m);
  assert.match(created[1].description, /^Исполнитель: Secretary$/m);
});

test("open board cards are read with assignee, due date and summary", async () => {
  const card = (id, overrides) => ({
    id,
    identifier: `TASK-${id}`,
    title: "Сделать воронку",
    columnId: 20,
    assigneeUserId: null,
    dueDate: null,
    description: "Воронка для запуска курса.\n\nИсполнитель: Аня\n\n> цитата",
    ...overrides,
  });
  board = [
    card(1, { dueDate: "2026-11-06" }),
    card(2, { title: "Подготовить разбор", assigneeUserId: "user-liza", description: "Разбор недели." }),
    card(3, { columnId: 23 }),
    card(4, { title: "Карточка без описания", description: null }),
  ];
  const plan = await PlanBoard.open(configuration);
  assert.deepEqual(await plan.listOpenTasks(), [
    { title: "Сделать воронку", assignee: "Аня", dueDate: "2026-11-06", summary: "Воронка для запуска курса." },
    { title: "Подготовить разбор", assignee: "Лиза Петрова", dueDate: null, summary: "Разбор недели." },
    { title: "Карточка без описания", assignee: null, dueDate: null, summary: "" },
  ]);
});

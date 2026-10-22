import type { BridgeName, MatrixUserId } from "../matrix-ids.js";

/** Element's room widget and pinned-layout state events. */
export const widgetEventType = "im.vector.modular.widgets";
export const widgetLayoutEventType = "io.element.widgets.layout";
export const newChatWidgetId = "cirqle_new_chat";

/**
 * The form pinned above «➕ Новый чат» in Element on computers. Element fills in
 * the theme and appends `widgetId` and `parentUrl`. Element X shows no custom
 * widgets, so on phones staff keep writing the commands.
 */
export function newChatWidget(publicUrl: string, bridge: BridgeName, owner: MatrixUserId) {
  return {
    widget: {
      type: "m.custom",
      url: `${publicUrl}/widget/new-chat?bridge=${bridge}&theme=$org.matrix.msc2873.client_theme`,
      name: "Новый чат",
      data: {},
      id: newChatWidgetId,
      creatorUserId: owner,
    },
    layout: { widgets: { [newChatWidgetId]: { container: "top", index: 0, width: 100, height: 40 } } },
  };
}

/**
 * Turns the form into the same text a staff member would type, and sends it as
 * them through Element (widget API, MSC2762), so the room's command handler and
 * its checks stay the only path:
 *
 *   Element ──capabilities──> form asks to send m.text ──> Element asks the person once
 *   form ──send_event "+1469…" / "группа Name: a, b"──> Element sends it as the person ──> relay bot answers below
 */
export const newChatWidgetPageHtml = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Новый чат</title>
<style>
  :root { color-scheme: light; --bg: #fff; --fg: #1b1d22; --muted: #656d77; --line: #c1c6cd; }
  .dark { color-scheme: dark; --bg: #15191e; --fg: #ebeef2; --muted: #a9b2bc; --line: #394049; }
  body { margin: 0; padding: 10px 14px; background: var(--bg); color: var(--fg); font: 14px/1.4 Inter, -apple-system, system-ui, sans-serif; }
  form { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 8px; }
  label { width: 110px; align-self: center; color: var(--muted); }
  input { flex: 1; min-width: 140px; padding: 7px 10px; border: 1px solid var(--line); border-radius: 8px; background: transparent; color: inherit; font: inherit; }
  button { padding: 7px 14px; border: 0; border-radius: 8px; background: #0dbd8b; color: #fff; font: inherit; font-weight: 600; cursor: pointer; }
  button:disabled { opacity: .5; cursor: default; }
  #status { min-height: 20px; color: var(--muted); }
  #status.error { color: #e0245e; }
</style>
</head>
<body>
<form id="chat">
  <label for="person">Новый чат</label>
  <input id="person" autocomplete="off">
  <button>Открыть чат</button>
</form>
<form id="group">
  <label for="name">Новая группа</label>
  <input id="name" placeholder="Название" autocomplete="off">
  <input id="people" autocomplete="off">
  <button>Создать группу</button>
</form>
<form id="channel" hidden>
  <label for="channel-name">Новый канал</label>
  <input id="channel-name" placeholder="Название канала WhatsApp" maxlength="100" autocomplete="off">
  <button>Создать канал</button>
</form>
<div id="status">Ждём разрешения Element…</div>
<script>
const params = new URLSearchParams(location.search);
const telegram = params.get("bridge") === "telegram";
const widgetId = params.get("widgetId");
const parentOrigin = params.get("parentUrl") ? new URL(params.get("parentUrl")).origin : "";
const capability = "org.matrix.msc2762.send.event:m.room.message#m.text";
const status = document.getElementById("status");
const buttons = document.querySelectorAll("button");
const person = document.getElementById("person");
const name = document.getElementById("name");
const people = document.getElementById("people");
const waiting = new Map();
let lastRequest = 0;

if (params.get("theme") === "dark") document.documentElement.classList.add("dark");
const channelName = document.getElementById("channel-name");
document.getElementById("channel").hidden = telegram;
person.placeholder = telegram ? "+14695551234 или @anna" : "+14695551234";
people.placeholder = telegram ? "Участники: +14695551234, @anna" : "Участники: +14695551234, +12145550000";

function show(text, error) {
  status.textContent = text;
  status.className = error ? "error" : "";
}

function enable(on) {
  buttons.forEach(button => { button.disabled = !on; });
}

enable(false);
if (!parentOrigin) show("Эта форма работает внутри Element.", true);

window.addEventListener("message", event => {
  const message = event.data;
  if (event.origin !== parentOrigin || !message || message.widgetId !== widgetId) return;
  if (message.api === "fromWidget" && message.response) {
    waiting.get(message.requestId)?.(message.response);
    waiting.delete(message.requestId);
    return;
  }
  if (message.api !== "toWidget" || message.response) return;
  let response = {};
  if (message.action === "capabilities") response = { capabilities: [capability] };
  if (message.action === "supported_api_versions") response = { supported_versions: ["0.0.1", "0.0.2"] };
  if (message.action === "notify_capabilities") {
    const allowed = message.data.approved.includes(capability);
    enable(allowed);
    show(allowed ? "" : "Element не разрешил форме писать от вашего имени. Пишите команду в чат ниже.", !allowed);
  }
  window.parent.postMessage({ ...message, response }, parentOrigin);
});

function sendText(body) {
  const requestId = "cirqle-" + ++lastRequest;
  return new Promise(resolve => {
    waiting.set(requestId, resolve);
    window.parent.postMessage({
      api: "fromWidget", widgetId, requestId, action: "send_event",
      data: { type: "m.room.message", content: { msgtype: "m.text", body } },
    }, parentOrigin);
  });
}

async function submit(body, fields) {
  enable(false);
  const response = await sendText(body);
  enable(true);
  if (response.error) {
    show("Не отправилось: " + response.error.message, true);
    return;
  }
  fields.forEach(field => { field.value = ""; });
  show("Отправлено. Ответ со ссылкой появится в чате ниже.");
}

document.getElementById("chat").onsubmit = event => {
  event.preventDefault();
  if (person.value.trim()) submit(person.value.trim(), [person]);
};

document.getElementById("group").onsubmit = event => {
  event.preventDefault();
  const title = name.value.trim();
  if (!title || !people.value.trim()) {
    show("Укажите название группы и участников.", true);
    return;
  }
  submit("группа " + title + ": " + people.value.trim(), [name, people]);
};

document.getElementById("channel").onsubmit = event => {
  event.preventDefault();
  if (channelName.value.trim()) submit("канал " + channelName.value.trim(), [channelName]);
};
</script>
</body>
</html>
`;

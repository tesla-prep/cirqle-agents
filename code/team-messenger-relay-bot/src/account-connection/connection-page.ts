import type { BridgeName } from "../matrix-ids.js";

const steps: Record<BridgeName, { title: string; scan: string; code: string }> = {
  telegram: {
    title: "Подключите Telegram",
    scan: "<li>Откройте Telegram на телефоне</li><li>Настройки → Устройства → <b>Подключить устройство</b></li><li>Наведите камеру на этот код</li>",
    code: "",
  },
  whatsapp: {
    title: "Подключите WhatsApp",
    scan: "<li>Откройте WhatsApp на телефоне с этим номером</li><li>Настройки → Связанные устройства → <b>Привязка устройства</b></li><li>Наведите камеру на этот код</li>",
    code: "<li>Откройте WhatsApp на телефоне с этим номером</li><li>Настройки → Связанные устройства → <b>Привязка устройства</b></li><li>Внизу нажмите <b>«Связать по номеру телефона»</b></li><li>Введите этот код</li>",
  },
};

/**
 * The single page a teacher (Telegram) or an admin (WhatsApp number) sees. It
 * asks the server for the next step and shows it: a QR code, a pairing code,
 * an input field, or "connected".
 */
export function connectionPageHtml(bridge: BridgeName): string {
  const text = steps[bridge];
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${text.title} — CIRQLE</title>
<style>
  body { font-family: -apple-system, system-ui, sans-serif; background: #f5f5f7; margin: 0; display: grid; place-items: center; min-height: 100vh; }
  main { background: #fff; border-radius: 16px; padding: 32px; max-width: 420px; width: calc(100% - 32px); box-shadow: 0 4px 24px rgba(0,0,0,.06); text-align: center; }
  h1 { font-size: 22px; margin: 0 0 12px; }
  p, li { color: #444; line-height: 1.5; }
  ol { text-align: left; padding-left: 20px; }
  #qr svg { width: 260px; height: 260px; }
  .code { font: 600 32px ui-monospace, monospace; letter-spacing: 4px; margin: 16px 0; }
  input { font-size: 16px; padding: 10px; width: 100%; box-sizing: border-box; border: 1px solid #ccc; border-radius: 8px; margin: 8px 0; }
  button { font-size: 16px; padding: 10px 20px; border: 0; border-radius: 8px; background: #2481cc; color: #fff; cursor: pointer; }
  .link { background: none; color: #2481cc; padding: 4px; font-size: 14px; }
  .muted { color: #888; font-size: 14px; }
  .error { color: #c0392b; }
</style>
</head>
<body>
<main id="app"><p class="muted">Загрузка…</p></main>
<script>
const app = document.getElementById("app");
const base = location.pathname.replace(/\\/$/, "");
const steps = ${JSON.stringify(text)};
let generation = 0;

async function call(path, body) {
  const response = await fetch(base + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
  });
  return response.json();
}

function escape(text) {
  return String(text).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

async function begin(flow) {
  const mine = ++generation;
  app.innerHTML = '<p class="muted">Загрузка…</p>';
  show(await call("/start", { flow }), mine);
}

async function wait(mine) {
  const view = await call("/next");
  if (mine === generation) show(view, mine);
}

function show(view, mine) {
  if (view.state === "scan") {
    app.innerHTML = '<h1>' + steps.title + '</h1><ol>' + steps.scan + '</ol>'
      + '<div id="qr">' + view.qrSvg + '</div>'
      + '<p class="muted">Код обновляется сам. Не закрывайте страницу.</p>'
      + '<button class="link" id="phone">Нет камеры? Подключить по номеру телефона</button>';
    document.getElementById("phone").onclick = () => begin("phone");
    wait(mine);
  } else if (view.state === "code") {
    app.innerHTML = '<h1>' + steps.title + '</h1><ol>' + steps.code + '</ol>'
      + '<div class="code">' + escape(view.code) + '</div>'
      + '<p class="muted">Ждём, пока вы введёте код…</p>';
    wait(mine);
  } else if (view.state === "input") {
    app.innerHTML = '<h1>' + steps.title + '</h1><form id="form">'
      + view.fields.map(f => '<p>' + escape(f.label) + '</p>'
        + '<input name="' + escape(f.id) + '" type="' + (f.type === "password" ? "password" : "text")
        + '" required autofocus>').join("")
      + '<button>Продолжить</button></form>';
    document.getElementById("form").onsubmit = async event => {
      event.preventDefault();
      const fields = Object.fromEntries(new FormData(event.target));
      app.innerHTML = '<p class="muted">Проверяем…</p>';
      const next = await call("/next", { fields });
      if (mine === generation) show(next, mine);
    };
  } else if (view.state === "connected") {
    app.innerHTML = '<h1>Готово ✅</h1><p>Аккаунт подключён'
      + (view.accountName ? ': <b>' + escape(view.accountName) + '</b>' : '')
      + '.</p><p class="muted">Эту страницу можно закрыть.</p>';
  } else {
    app.innerHTML = '<h1>Не получилось</h1><p class="error">' + escape(view.message) + '</p>'
      + '<button onclick="location.reload()">Попробовать ещё раз</button>';
  }
}

begin("qr").catch(() => show({ state: "error", message: "Сервер недоступен. Попробуйте позже." }));
</script>
</body>
</html>
`;
}

export const invalidLinkHtml = `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Ссылка недействительна</title></head>
<body style="font-family: system-ui, sans-serif; text-align: center; padding: 48px">
<h1>Ссылка недействительна</h1><p>Попросите администратора прислать новую ссылку.</p>
</body></html>
`;

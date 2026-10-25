/**
 * The page a teacher opens from their link to sign in to the Telegram number
 * the school issued them. Teachers are English-speaking tutors; admins read
 * Directory in Russian. The page asks the server for the state and shows it:
 *
 *   ready ──Start──> signing-in: the number, then the login code as it arrives ──> done
 */
export const teacherSignInPageHtml = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Your CIRQLE Telegram account</title>
<style>
  body { font-family: -apple-system, system-ui, sans-serif; background: #f5f5f7; margin: 0; display: grid; place-items: center; min-height: 100vh; }
  main { box-sizing: border-box; background: #fff; border-radius: 16px; padding: 28px 24px; max-width: 440px; width: calc(100% - 32px); box-shadow: 0 4px 24px rgba(0,0,0,.06); }
  h1 { font-size: 22px; margin: 0 0 12px; text-align: center; }
  p, li { color: #444; line-height: 1.5; }
  ol, ul { padding-left: 20px; }
  .big { font: 600 30px ui-monospace, monospace; letter-spacing: 2px; text-align: center; margin: 8px 0 4px; }
  .center { text-align: center; }
  button { font-size: 16px; padding: 10px 20px; border: 0; border-radius: 8px; background: #2481cc; color: #fff; cursor: pointer; }
  .link { background: none; color: #2481cc; padding: 4px; font-size: 14px; }
  .muted { color: #888; font-size: 14px; }
  .error { color: #c0392b; }
</style>
</head>
<body>
<main id="app"><p class="muted center">Loading…</p></main>
<script>
const app = document.getElementById("app");
const base = location.pathname.replace(/\\/$/, "");
let timer;

async function call(path) {
  const response = await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  if (!response.ok) throw new Error("server error");
  return response.json();
}

function escape(text) {
  return String(text).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

async function refresh(path) {
  clearTimeout(timer);
  try { show(await call(path)); }
  catch { show({ state: "unavailable" }); }
}

function show(view) {
  if (view.state === "ready") {
    app.innerHTML = '<h1>Your CIRQLE Telegram account</h1>'
      + '<p>CIRQLE gives you a Telegram account for talking with your students and their parents. '
      + 'The school team sees these chats and can answer in them too.</p>'
      + '<ol><li>Install Telegram on your phone. If you already use Telegram, open <b>Settings → Add Account</b>: '
      + 'your personal account stays as it is.</li>'
      + '<li>Press <b>Start</b>. This page then shows the phone number to enter and the login code.</li></ol>'
      + '<p class="center"><button id="start">Start</button></p>';
    document.getElementById("start").onclick = () => {
      app.innerHTML = '<p class="muted center">Preparing your account…</p>';
      refresh("/start");
    };
  } else if (view.state === "signing-in") {
    app.innerHTML = '<h1>Sign in to Telegram</h1>'
      + '<p>1. In Telegram, enter this phone number:</p>'
      + '<div class="big">' + escape(view.phone) + '</div>'
      + '<p class="center"><button class="link" id="copy">Copy number</button></p>'
      + '<p>2. Telegram sends the login code here:</p>'
      + (view.code ? '<div class="big">' + escape(view.code) + '</div>'
                   : '<p class="muted center">Waiting for the code…</p>')
      + '<p class="muted center">This page updates by itself. Sign in within an hour.</p>';
    document.getElementById("copy").onclick = () => navigator.clipboard.writeText(view.phone);
    timer = setTimeout(() => refresh("/status"), 3000);
  } else if (view.state === "done") {
    app.innerHTML = '<h1>You are signed in ✅</h1>'
      + '<p>Use this account for your students and parents. To keep it working, please:</p>'
      + '<ul><li><b>DO NOT</b> end other sessions in <b>Settings → Devices</b>;</li><li><b>DO NOT</b> change the phone number;</li>'
      + '<li><b>DO NOT</b> change <b>Settings → Privacy and Security</b>: the school keeps them.</li></ul>'
      + '<p class="muted">You can close this page.</p>';
  } else if (view.state === "closed") {
    app.innerHTML = '<h1>This link no longer works</h1><p>Ask your CIRQLE administrator for a new one.</p>';
  } else {
    app.innerHTML = '<h1>Something went wrong</h1>'
      + '<p class="error">We could not prepare your account. Try again in a few minutes or contact your CIRQLE administrator.</p>'
      + '<p class="center"><button onclick="location.reload()">Try again</button></p>';
  }
}

refresh("/status");
</script>
</body>
</html>
`;

export const invalidTeacherLinkHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Link no longer works</title></head>
<body style="font-family: system-ui, sans-serif; text-align: center; padding: 48px">
<h1>This link no longer works</h1><p>Ask your CIRQLE administrator for a new one.</p>
</body></html>
`;

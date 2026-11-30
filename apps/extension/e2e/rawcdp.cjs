// Minimal browser-level CDP client (Node's global WebSocket). Used only to drive the action popup,
// which Playwright does not expose as a Page. Needs the browser started with --remote-debugging-port=0.
const fs = require("fs");
const path = require("path");

async function connect(userDataDir) {
  const [port] = fs.readFileSync(path.join(userDataDir, "DevToolsActivePort"), "utf8").split("\n");
  const ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    const p = pending.get(m.id);
    if (p) { pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); }
  };
  const send = (method, params = {}, sessionId) =>
    new Promise((res, rej) => { const i = ++id; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
  return { send, close: () => ws.close() };
}

// Evaluate an expression inside the first target whose URL contains `urlPart`.
async function evalIn(bcdp, urlPart, expression) {
  const { targetInfos } = await bcdp.send("Target.getTargets");
  const t = targetInfos.find((x) => x.url.includes(urlPart));
  if (!t) return { missing: true };
  const { sessionId } = await bcdp.send("Target.attachToTarget", { targetId: t.targetId, flatten: true });
  const r = await bcdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
  await bcdp.send("Target.detachFromTarget", { sessionId }).catch(() => {});
  return r.result?.value;
}

module.exports = { connect, evalIn };

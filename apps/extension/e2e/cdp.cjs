// Helpers to reach the extension's UI, which lives in a CLOSED shadow root (invisible to page scripts
// and Playwright selectors). CDP DOM.getDocument({pierce:true}) still exposes closed shadow roots to
// DevTools-level clients, and Input.dispatchMouseEvent produces trusted clicks (isTrusted === true).
// A frame is identified by its URL: the pass100-ui host is only accepted when its owning document has that URL.

async function findHost(cdp, url) {
  const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true });
  const stack = [{ n: root, doc: root.documentURL }];
  while (stack.length) {
    const { n, doc } = stack.pop();
    if (n.nodeName === "PASS100-UI" && (url === undefined || doc === url)) return n;
    for (const c of n.children || []) stack.push({ n: c, doc });
    for (const s of n.shadowRoots || []) stack.push({ n: s, doc });
    if (n.contentDocument) stack.push({ n: n.contentDocument, doc: n.contentDocument.documentURL });
  }
  return null;
}

// nodeId of the closed shadow root of pass100-ui in the given frame, or null.
async function uiRootId(cdp, url) {
  const host = await findHost(cdp, url);
  if (!host) return null;
  const sr = (host.shadowRoots || [])[0];
  if (sr) return sr.nodeId;
  const { node } = await cdp.send("DOM.describeNode", { backendNodeId: host.backendNodeId, depth: -1, pierce: true });
  return node?.shadowRoots?.[0]?.nodeId ?? null;
}

async function queryAll(cdp, selector, url) {
  const rootId = await uiRootId(cdp, url);
  if (!rootId) return [];
  const { nodeIds } = await cdp.send("DOM.querySelectorAll", { nodeId: rootId, selector });
  return nodeIds;
}

async function texts(cdp, selector, url) {
  const out = [];
  for (const nodeId of await queryAll(cdp, selector, url)) {
    const { object } = await cdp.send("DOM.resolveNode", { nodeId });
    const r = await cdp.send("Runtime.callFunctionOn", {
      objectId: object.objectId,
      functionDeclaration: "function(){return this.innerText || this.textContent || ''}",
      returnByValue: true,
    });
    out.push(String(r.result.value).trim());
  }
  return out;
}

// Trusted click at the centre of the index-th node matching selector inside the closed UI root.
async function trustedClick(cdp, selector, index = 0, url) {
  const ids = await queryAll(cdp, selector, url);
  if (!ids[index]) throw new Error(`no UI node for ${selector} [${index}]`);
  const { model } = await cdp.send("DOM.getBoxModel", { nodeId: ids[index] });
  const q = model.content;
  const x = (q[0] + q[2] + q[4] + q[6]) / 4;
  const y = (q[1] + q[3] + q[5] + q[7]) / 4;
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
}

async function waitFor(fn, ms = 6000, step = 150) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, step));
  }
  return last;
}

module.exports = { findHost, uiRootId, queryAll, texts, trustedClick, waitFor };

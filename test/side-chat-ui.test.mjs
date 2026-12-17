import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setImmediate as tick } from "node:timers/promises";
import test from "node:test";
import { JSDOM } from "jsdom";
import { startChatPage } from "../web/app.js";

const html = await readFile(new URL("../web/index.html", import.meta.url), "utf8");
const comparison = `<p id="prose">repeat &amp; 🌙 and repeat &amp; 🌙</p>
<ul><li>Parent<ul><li id="nested">Nested <em>point</em></li></ul></li></ul>
<pre><code id="example">const label = "Moon &amp; 🌙";\n</code></pre>
<table><thead><tr><th>Design</th><th>Decision</th></tr></thead><tbody>
<tr><td><strong>repeat</strong></td><td>A &amp; B 🌙</td></tr>
<tr><td><strong>repeat</strong></td><td>A &amp; B 🌙</td></tr>
</tbody></table>
<p id="later">After the example</p>`;
const markdown = ["repeat & 🌙 and repeat & 🌙", "", "- Parent", "  - Nested *point*", "", "```js", 'const label = "Moon & 🌙";', "```", "", "| Design | Decision |", "| --- | --- |", "| **repeat** | A & B 🌙 |", "| **repeat** | A & B 🌙 |", "", "After the example"].join("\n");
const json = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
const rect = (top) => ({ left: 10, right: 160, top, bottom: top + 20, height: 20 });

async function page(t, { complete, enabled = true, otherSource = "" } = {}) {
  const dom = new JSDOM(html, { url: "http://127.0.0.1:1234/#test-token", pretendToBeVisual: true });
  const { window } = dom;
  const { document } = window;
  t.after(() => window.close());
  const $ = (id) => document.getElementById(id);
  const calls = [], copied = [], notes = [], jumps = [];
  const timers = new Map();
  let nextTimer = 0;
  window.setTimeout = (fn, delay) => { timers.set(++nextTimer, { fn, delay }); return nextTimer; };
  window.clearTimeout = (id) => timers.delete(id);
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  window.HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new window.Event("close")); };
  window.Range.prototype.getBoundingClientRect = function () {
    const element = this.startContainer.parentElement;
    const id = element.closest("[data-response-id]")?.dataset.responseId;
    jumps.push({ id, offset: this.startOffset, text: this.toString() });
    return rect(150 + this.startOffset + (id === "other" ? 40 : 0));
  };
  $("response").getBoundingClientRect = () => rect(20);
  window.CSS = { highlights: new Map() };
  window.Highlight = class { constructor(range) { this.range = range; } };
  Object.defineProperty(window.navigator, "clipboard", { value: { writeText: async (text) => copied.push(text) } });
  const message = (id, source, role = "assistant", extra) => {
    const fragment = document.createElement("div");
    fragment.innerHTML = source;
    return { id, role, html: source, text: fragment.textContent, ...extra };
  };
  const messages = [message("user", "<p>Compare the designs.</p>", "user"),
    message("comparison", comparison, "assistant", { markdown, canBranch: true }),
    message("other", `<p id='other-prose'>repeat &amp; 🌙</p>${otherSource}`)];
  const saved = { id: "saved", name: "Saved chat", status: "saved", canRead: true };
  const live = { id: "live", name: "Designs", status: "ready", canRead: true };
  window.fetch = async (path, options) => {
    if (path === "/logo.png") return { ok: false };
    assert.equal(options.headers.Authorization, "Bearer test-token");
    const body = options.body && JSON.parse(options.body);
    calls.push({ path, body });
    if (path.startsWith("/api/response")) return json({ protocol: 2, mode: "chat", busy: false, cursor: "other",
      messages: path.includes("?") ? [] : messages, sessionId: "live", sideChat: enabled, team: true });
    if (path === "/api/side-chat") return complete ? complete(body) : json({ answer: `Answer to ${body.text}` });
    if (path.startsWith("/api/related-chats")) return json({ liveId: live.id, current: path.includes("?") ? saved : live,
      continuedFrom: path.includes("?") ? [live] : [saved], continuedIn: [] });
    if (path === "/api/session?id=saved") return json({ messages: [message("comparison", "<p>Saved reply</p>")] });
    if (path.startsWith("/api/team?")) return json({ phase: "active", revision: 1, taskId: "fixture", round: 1, maxRounds: 2, roles: [] });
    if (path === "/api/markdown") return json({ html: "" });
    if (["/api/chat", "/api/session/branch", "/api/connection"].includes(path)) return json({});
    return json({ error: "Not in fixture" }, 404);
  };
  await startChatPage(window, { loadNotes: async () => ({ mountChatNotes: () => ({ append: (fragment) => notes.push(fragment) }) }) });
  // The optional Teams module and its first refresh load after startChatPage returns.
  for (let i = 0; i < 100 && !calls.some(({ path }) => path.startsWith("/api/team?")); i++) await tick();
  assert.equal($("team-view-toggle").hidden, false);
  await tick();
  const main = $("response");
  const reply = main.querySelector('[data-response-id="comparison"]');
  const askButton = $("side-chat-selection");
  function select(node, { start, end, endNode = node } = {}) {
    const range = document.createRange();
    range.selectNodeContents(node);
    if (start !== undefined) range.setStart(node, start);
    if (end !== undefined) range.setEnd(endNode, end);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
    (node.nodeType === 3 ? node.parentElement : node).dispatchEvent(new window.MouseEvent("mouseup", { bubbles: true }));
    return range;
  }
  function ask(node, offsets) {
    const range = select(node, offsets);
    assert.equal($("reply-selection-actions").hidden, false);
    assert.equal(askButton.hidden, false);
    askButton.click();
    return range;
  }
  function input(id, text) {
    $(id).value = text;
    $(id).dispatchEvent(new window.Event("input", { bubbles: true }));
  }
  function submit(id) { $(id).dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })); }
  function send(text) {
    if (text !== undefined) input("side-chat-input", text);
    submit("side-chat-form");
  }
  async function pollNow() {
    const [id, { fn }] = Array.from(timers).find(([, entry]) => entry.delay === 0);
    timers.delete(id);
    await fn();
  }
  const tabs = () => Array.from($("side-chat-topics").children);
  const posts = (path = "/api/side-chat") => calls.filter((call) => call.path === path).map(({ body }) => body);
  async function showSaved() {
    $("explorer-toggle").click();
    await tick();
    $("session-list").querySelector('[data-row-action="saved:open"]').click();
    await tick();
  }
  return { window, document, $, main, reply, messages, select, ask, input, submit, send, pollNow, tabs, posts, showSaved,
    jumps, copied, notes, highlight: () => window.CSS.highlights.get("pi-side-source")?.range };
}

function expectedAnchor(reply, range) {
  const prefix = reply.ownerDocument.createRange();
  prefix.selectNodeContents(reply);
  prefix.setEnd(range.startContainer, range.startOffset);
  const raw = range.toString();
  const start = prefix.toString().length + raw.length - raw.trimStart().length;
  const quote = raw.trim();
  return { responseId: reply.dataset.responseId, start, end: start + quote.length, quote };
}

test("Live rich selections open side chats with exact rendered anchors", async (t) => {
  const f = await page(t);
  const repeated = "repeat & 🌙";
  const last = f.$("prose").textContent.lastIndexOf(repeated);
  const regions = [[f.$("prose").firstChild, { start: last, end: last + repeated.length }],
    [f.$("nested")], [f.$("example")], [f.reply.querySelector("tbody td:last-child")]];
  for (const [node, offsets] of regions) {
    const range = f.ask(node, offsets);
    const expected = expectedAnchor(f.reply, range);
    assert.equal(f.window.getSelection().toString(), range.toString(), "opening does not consume native selection");
    assert.equal(f.$("annotate-selection").hidden, false);
    assert.equal(f.$("note-selection").hidden, false);
    f.send(`Discuss ${expected.quote}`);
    assert.deepEqual(f.posts().at(-1).anchor, expected);
    assert.equal(f.messages[1].text.slice(expected.start, expected.end), expected.quote);
    await tick();
  }
  assert.deepEqual(f.posts()[0].anchor, { responseId: "comparison", start: last, end: last + repeated.length, quote: repeated });
  f.select(f.main.querySelector(".user-turn p"));
  assert.equal(f.$("reply-selection-actions").hidden, true);
  f.select(f.$("later").firstChild, { start: 0, end: 5, endNode: f.$("other-prose").firstChild });
  assert.equal(f.$("reply-selection-actions").hidden, true);
  await f.showSaved();
  f.select(f.$("saved-response").querySelector("p"));
  assert.equal(f.$("reply-selection-actions").hidden, true);
  assert.equal(f.$("saved-response").querySelector(".side-row-action"), null);
  const unsupported = await page(t, { enabled: false });
  unsupported.select(unsupported.$("prose"));
  assert.equal(unsupported.$("side-chat-toggle").hidden, true);
  assert.equal(unsupported.$("side-chat-selection").hidden, true);
  assert.equal(unsupported.$("reply-selection-actions").hidden, false);
});

test("Table row controls reopen exact anchors without changing selection or copy", async (t) => {
  const f = await page(t);
  const rows = Array.from(f.reply.querySelectorAll("tbody tr"));
  const anchors = [];
  for (const row of rows) {
    const control = row.querySelector(".side-row-action");
    assert.equal(control.dataset.label, "Ask");
    const range = f.select(row);
    const expected = expectedAnchor(f.reply, range);
    assert.equal(range.toString(), "repeatA & B 🌙");
    control.click();
    assert.equal(control.dataset.label, "Open");
    assert.equal(f.window.getSelection().toString(), "repeatA & B 🌙");
    assert.ok(row.classList.contains("side-source-active"));
    f.send(`Row ${anchors.length + 1}`);
    anchors.push(f.posts().at(-1).anchor);
    assert.deepEqual(anchors.at(-1), expected);
    await tick();
  }
  assert.deepEqual(f.tabs().map(tab => tab.textContent), ["repeat", "repeat · 2"]);
  assert.equal(f.$("side-chat-source").textContent, "repeat · A & B 🌙");
  assert.notEqual(anchors[0].start, anchors[1].start);
  assert.equal(anchors[0].quote, anchors[1].quote);
  rows[0].querySelector("button").click();
  assert.equal(f.tabs().length, 2);
  assert.ok(rows[0].classList.contains("side-source-active"));
  assert.ok(!rows[1].classList.contains("side-source-active"));
  assert.match(f.$("side-chat-history").textContent, /Answer to Row 1/);
  rows[0].getBoundingClientRect = () => rect(125);
  rows[1].getBoundingClientRect = () => rect(250);
  f.$("side-chat-jump").click();
  assert.equal(f.main.scrollTop, 89, "jump uses the original row, not the duplicate");
  assert.equal(f.reply.textContent, f.messages[1].text);
  f.reply.querySelector(".code-copy").click();
  f.reply.parentElement.querySelector(".reply-copy").click();
  assert.deepEqual(f.copied, ['const label = "Moon & 🌙";\n', markdown]);
  f.select(f.$("later"));
  f.$("annotate-selection").click();
  f.input("comment", "A later offset?");
  f.submit("comment-form");
  f.$("send").click();
  assert.deepEqual(f.posts("/api/chat")[0].annotations, [{ responseId: "comparison", quote: "After the example",
    start: f.messages[1].text.indexOf("After the example"), end: f.messages[1].text.length, comment: "A later offset?" }]);
  await tick();
});

test("Show in reply targets the active reply and offsets rather than matching quote text", async (t) => {
  const codePrefix = "0123456789".repeat(12);
  const codeQuote = "selectedEnd";
  const codeLine = `${codePrefix}${codeQuote}${" ".repeat(20)}`;
  const f = await page(t, { otherSource: `<pre><code id="long-line">${codeLine}</code></pre>` });
  const text = "repeat & 🌙";
  const last = f.$("prose").textContent.lastIndexOf(text);
  f.ask(f.$("prose").firstChild, { start: last, end: last + text.length });
  f.ask(f.$("other-prose"));
  assert.equal(f.main.scrollTop, 0, "opening does not jump");
  assert.equal(f.highlight().startContainer.parentElement.id, "other-prose");
  f.$("side-chat-jump").click();
  assert.deepEqual(f.jumps.at(-1), { id: "other", offset: 0, text });
  assert.equal(f.main.scrollTop, 154);
  f.tabs()[0].click();
  assert.equal(f.main.scrollTop, 154, "switching does not jump");
  assert.equal(f.highlight().startOffset, last);
  assert.equal(f.highlight().toString(), text);
  assert.equal(f.$("side-chat-source").textContent, text);
  f.$("side-chat-jump").click();
  assert.deepEqual(f.jumps.at(-1), { id: "comparison", offset: last, text });
  assert.equal(f.main.scrollTop, 154 + 114 + last);

  // JSDOM has no layout. Model a bordered code scrollport and text whose
  // viewport coordinates move with scrollLeft.
  const code = f.$("long-line");
  const pre = code.closest("pre");
  pre.getBoundingClientRect = () => rect(150);
  Object.defineProperties(pre, { clientLeft: { value: 2 }, clientWidth: { value: 144 }, scrollWidth: { value: 44 + codeLine.length * 8 } });
  const scrollportLeft = 12, scrollportRight = 156;
  const measureRange = f.window.Range.prototype.getBoundingClientRect;
  f.window.Range.prototype.getBoundingClientRect = function () {
    const bounds = measureRange.call(this);
    if (this.startContainer.parentElement !== code) return bounds;
    return { ...bounds, left: 18 + this.startOffset * 8 - pre.scrollLeft, right: 18 + this.endOffset * 8 - pre.scrollLeft };
  };
  const start = codePrefix.length, end = start + codeQuote.length;
  const rightAligned = 18 + end * 8 - scrollportRight;
  const leftAligned = 18 + start * 8 - scrollportLeft;
  const mainTop = f.main.scrollTop;
  pre.scrollLeft = rightAligned;
  f.ask(code.firstChild, { start, end });
  assert.equal(pre.scrollLeft, rightAligned, "opening does not horizontally scroll code");
  pre.scrollLeft = 0;
  f.tabs()[0].click();
  f.tabs()[2].click();
  assert.equal(pre.scrollLeft, 0, "switching does not horizontally scroll code");
  assert.equal(f.main.scrollTop, mainTop);
  assert.equal(f.highlight().startContainer, code.firstChild);
  assert.equal(f.highlight().toString(), codeQuote);
  f.$("side-chat-jump").click();
  assert.deepEqual(f.jumps.at(-1), { id: "other", offset: start, text: codeQuote });
  assert.equal(pre.scrollLeft, rightAligned, "explicit jump reveals the offscreen end of the line");
  assert.equal(f.main.scrollTop, mainTop + 154 + start, "explicit jump still navigates Main vertically");
  pre.scrollLeft = rightAligned - 8;
  f.$("side-chat-jump").click();
  assert.equal(pre.scrollLeft, rightAligned, "jump also reveals a partially right-clipped selection");
  pre.scrollLeft = leftAligned + 8;
  f.$("side-chat-jump").click();
  assert.equal(pre.scrollLeft, leftAligned, "jump also reveals a partially left-clipped selection");
  assert.equal(f.main.scrollLeft, 0, "only the source's enclosing horizontal scroller moves");
});

test("Side topics keep independent messages and drafts through hide reopen and view changes", async (t) => {
  const f = await page(t);
  f.input("chat-input", "Unsent Main draft");
  const mainBefore = f.main.innerHTML;
  f.ask(f.$("nested"));
  f.send("A first turn");
  await tick();
  f.input("side-chat-input", "An unsent A follow-up");
  f.ask(f.$("later"));
  f.input("side-chat-input", "Unsent B");
  f.$("side-chat-hide").click();
  assert.equal(f.$("side-chat").hidden, true);
  assert.equal(f.$("side-chat-toggle").getAttribute("aria-expanded"), "false");
  f.$("side-chat-toggle").click();
  assert.equal(f.$("side-chat").hidden, false);
  assert.equal(f.$("side-chat-input").value, "Unsent B");
  assert.equal(f.$("side-chat-input").labels[0].textContent, "Only in this side chat");
  assert.doesNotMatch(f.$("side-chat-history").textContent, /A first turn/);
  f.tabs()[0].click();
  await f.showSaved();
  assert.equal(f.$("side-chat").hidden, true);
  assert.equal(f.$("side-chat-toggle").hidden, true);
  f.send();
  f.$("back-to-live").click();
  assert.ok(!f.$("team-view-toggle").hidden);
  f.$("team-view-toggle").click();
  assert.equal(f.$("team-panel").hidden, false);
  assert.equal(f.$("side-chat").hidden, true);
  f.send();
  f.$("team-view-toggle").click();
  assert.equal(f.$("side-chat").hidden, false);
  assert.match(f.$("side-chat-history").textContent, /Answer to A first turn/);
  assert.equal(f.$("side-chat-input").value, "An unsent A follow-up");
  f.tabs()[1].click();
  assert.equal(f.$("side-chat-input").value, "Unsent B");
  assert.equal(f.$("chat-input").value, "Unsent Main draft");
  assert.equal(f.main.innerHTML, mainBefore);
  assert.equal(f.posts().length, 1);
  assert.deepEqual(f.posts("/api/chat"), []);
});

test("Side composer sends with Enter without intercepting newlines or IME composition", async (t) => {
  const f = await page(t);
  f.ask(f.$("nested"));
  const input = f.$("side-chat-input");
  input.focus();
  f.input("side-chat-input", "A follow-up");
  const enter = options => input.dispatchEvent(new f.window.KeyboardEvent("keydown", {
    key: "Enter", bubbles: true, cancelable: true, ...options,
  }));
  assert.equal(enter({ shiftKey: true }), true);
  assert.equal(enter({ isComposing: true }), true);
  assert.equal(f.posts().length, 0);
  assert.equal(enter(), false);
  await tick();
  assert.deepEqual(f.posts().map(body => body.text), ["A follow-up"]);
  assert.deepEqual(f.posts("/api/chat"), []);
});

test("Pending answers and retry stay with the initiating side topic", async (t) => {
  const first = Promise.withResolvers(), failed = Promise.withResolvers(), ambiguous = Promise.withResolvers();
  let attempts = 0;
  const f = await page(t, { complete: ({ text }) => text === "Send on B" ? json({ answer: "Independent answer on B" }) :
    [first.promise, failed.promise, json({ answer: `Recovered ${text}` }),
      ambiguous.promise, json({ answer: `Reconciled ${text}` })][attempts++] });
  f.input("chat-input", "A Main message");
  f.ask(f.$("nested"));
  f.send("Pending on A");
  f.send();
  assert.equal(f.posts().length, 1);
  assert.equal(f.$("chat-send").disabled, false);
  assert.match(f.$("side-chat-status").textContent, /answering/);
  f.ask(f.$("later"));
  f.send("Send on B");
  await tick();
  f.input("side-chat-input", "Draft on B");
  first.resolve(json({ answer: "First answer on A" }));
  await tick();
  assert.equal(f.$("side-chat-input").value, "Draft on B");
  assert.match(f.$("side-chat-history").textContent, /Independent answer on B/);
  assert.doesNotMatch(f.$("side-chat-history").textContent, /First answer on A/);
  f.tabs()[0].click();
  assert.match(f.$("side-chat-history").textContent, /First answer on A/);
  f.send("Retry this question");
  f.tabs()[1].click();
  failed.resolve(json({ error: "Check provider sign-in, then retry." }, 502));
  await tick();
  assert.equal(f.$("side-chat-status").textContent, "");
  f.tabs()[0].click();
  assert.match(f.$("side-chat-status").textContent, /Check provider/);
  assert.equal(f.$("side-chat-input").value, "Retry this question");
  assert.equal(f.$("side-chat-send").textContent, "Retry");
  f.send();
  await tick();
  assert.notEqual(f.posts()[2].requestId, f.posts()[3].requestId);
  assert.equal(f.posts()[3].text, f.posts()[2].text);
  assert.equal(f.$("side-chat-history").querySelectorAll(".side-chat-message").length, 4);
  f.send("Recover lost delivery");
  f.$("side-chat-hide").click();
  ambiguous.reject(new TypeError("Lost response"));
  await tick();
  f.$("side-chat-toggle").click();
  assert.match(f.$("side-chat-status").textContent, /Could not confirm delivery/);
  f.send();
  await tick();
  assert.deepEqual(f.posts()[4], f.posts()[5]);
  assert.match(f.$("side-chat-history").textContent, /Reconciled Recover lost delivery/);
  f.tabs()[1].click();
  assert.equal(f.$("side-chat-input").value, "Draft on B");
  assert.equal(f.$("chat-input").value, "A Main message");
});

test("Side chat coexists with notes annotations Main rail branch explorer and Teams", async (t) => {
  const f = await page(t);
  f.ask(f.$("prose"));
  f.input("side-chat-input", "Keep this side draft");
  f.input("chat-input", "Keep this Main draft");
  f.select(f.$("nested"));
  f.$("note-selection").click();
  assert.equal(f.notes[0].querySelector("em").textContent, "point");
  // Focus precedes pointer selection; focusing afterwards collapses the range.
  f.main.focus();
  f.select(f.$("later"));
  assert.equal(f.window.getSelection().toString(), "After the example");
  f.main.dispatchEvent(new f.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  assert.equal(f.$("comment-dialog").open, true, "plain Enter still opens annotation");
  f.input("comment", "A queued annotation");
  f.submit("comment-form");
  f.main.querySelector(".user-turn").getBoundingClientRect = () => rect(85);
  f.$("turns").querySelector("button").click();
  assert.equal(f.main.scrollTop, 65);
  f.main.querySelector(".reply-branch").click();
  f.input("branch-chat-name", "Fictional subchat");
  f.submit("branch-chat-form");
  await tick();
  assert.deepEqual(f.posts("/api/session/branch"), [{ replyId: "comparison", name: "Fictional subchat" }]);
  await f.showSaved();
  assert.equal(f.$("saved-response").querySelector("p").textContent, "Saved reply");
  assert.equal(f.$("side-chat").hidden, true);
  f.$("back-to-live").click();
  f.$("team-view-toggle").click();
  assert.equal(f.$("side-chat").hidden, true);
  f.$("team-view-toggle").click();
  assert.equal(f.$("side-chat").hidden, false);
  assert.equal(f.$("chat-input").value, "Keep this Main draft");
  assert.equal(f.$("side-chat-input").value, "Keep this side draft");
  assert.equal(f.$("count").textContent, "1");
  f.$("send").click();
  await tick();
  assert.equal(f.posts("/api/chat")[0].annotations[0].comment, "A queued annotation");
  assert.equal(f.$("chat-input").value, "Keep this Main draft");
  await f.pollNow();
  f.submit("chat-form");
  await tick();
  assert.equal(f.posts("/api/chat")[1].text, "Keep this Main draft");
  assert.equal(f.$("side-chat-input").value, "Keep this side draft");
  assert.deepEqual(f.posts(), []);
});

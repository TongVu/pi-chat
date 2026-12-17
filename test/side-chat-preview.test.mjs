import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { startChatPage } from "../web/app.js";
import { startSideChatPreview } from "./preview-side-chat.mjs";

async function until(probe, label) {
  for (let n = 0; n < 200; n++) {
    const value = probe();
    if (value) return value;
    await delay(15);
  }
  assert.fail(label);
}

const labelOf = (element) => (element.getAttribute("aria-label") || element.textContent).trim();
const labelFor = (input) => input.getAttribute("aria-label") ??
  (input.labels?.length ? Array.from(input.labels).map((label) => label.textContent).join(" ") :
    (input.getAttribute("aria-labelledby") ?? "").split(" ").map((id) => input.ownerDocument.getElementById(id)?.textContent).join(" "));

test("One loopback preview runs the actual side chat UI and backend with an offline provider", async (t) => {
  const preview = await startSideChatPreview();
  const url = new URL(preview.url);
  assert.equal(url.hostname, "127.0.0.1");
  assert.match(url.hash, /^#[0-9a-f]{64}$/);
  t.after(preview.close);
  const page = await fetch(url);
  assert.equal(page.status, 200);
  for (const path of ["/app.js", "/chat/page.js", "/chat/side-chat.js", "/style.css"]) {
    assert.equal((await fetch(new URL(path, url))).status, 200, path);
  }
  assert.equal((await fetch(new URL("/api/response", url))).status, 401);
  assert.equal((await fetch(new URL("/api/side-chat", url), {
    method: "POST", headers: { Origin: url.origin, "Content-Type": "application/json" }, body: "{}",
  })).status, 401);
  const dom = new JSDOM(await page.text(), { url: url.href, pretendToBeVisual: true });
  const { window } = dom;
  const { document } = window;
  t.after(() => {
    window.dispatchEvent(new window.Event("pagehide"));
    window.close();
  });
  const rect = { left: 100, top: 150, right: 250, bottom: 170, width: 150, height: 20 };
  window.Range.prototype.getBoundingClientRect = () => rect;
  window.Range.prototype.getClientRects = () => [rect];
  window.HTMLElement.prototype.scrollIntoView = () => {};
  const posts = [];
  window.fetch = async (path, options) => {
    const response = await fetch(new URL(path, url), { ...options, headers: { ...options?.headers, Origin: url.origin } });
    if (path === "/api/side-chat") {
      posts.push({ status: response.status, body: JSON.parse(options.body), ...await response.clone().json() });
    }
    return response;
  };
  await startChatPage(window);
  const source = document.querySelector('[data-response-id="moonpost-comparison"]');
  assert.ok(source);
  assert.ok(source.querySelectorAll("table").length >= 5);
  assert.ok(source.querySelector("ul ul"));
  assert.ok(source.querySelector("pre code"));
  const main = document.getElementById("response");
  const mainBefore = main.textContent;
  function askAbout(heading) {
    const sourceHeading = Array.from(source.querySelectorAll("h2")).find((node) => node.textContent === heading);
    assert.ok(sourceHeading, heading);
    const range = document.createRange();
    range.selectNodeContents(sourceHeading);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
    sourceHeading.dispatchEvent(new window.MouseEvent("mouseup", { bubbles: true }));
    const actions = document.getElementById("reply-selection-actions");
    assert.equal(actions.hidden, false);
    const ask = Array.from(actions.querySelectorAll("button")).find((node) => labelOf(node) === "Ask in side chat");
    assert.ok(ask && !ask.hidden);
    ask.click();
  }
  function visibleAnswer(answer) {
    const tree = document.createTreeWalker(document.body, window.NodeFilter.SHOW_TEXT);
    for (let node = tree.nextNode(); node; node = tree.nextNode()) {
      if (node.data.includes(answer) && !node.parentElement.closest("[hidden]")) return true;
    }
    return false;
  }
  async function send(question, expectedPostCount) {
    const input = Array.from(document.querySelectorAll("textarea, input[type=text]")).find((node) =>
      labelFor(node).trim() === "Only in this side chat" && !node.closest("[hidden]"));
    assert.ok(input, "the independent composer is visible and labelled");
    input.value = question;
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
    assert.ok(input.form);
    input.form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    const result = await until(() => posts[expectedPostCount - 1], "the composer should post to /api/side-chat");
    assert.equal(result.status, 200);
    await until(() => visibleAnswer(result.answer), "the active side topic renders its reply");
    assert.equal(main.textContent, mainBefore);
    return result.answer;
  }
  askAbout("Message mapping");
  const first = await send("Why keep the name?", 1);
  askAbout("HTTP contract");
  const second = await send("When is a receipt returned?", 2);
  assert.equal(visibleAnswer(first), false);
  const tab = Array.from(document.querySelectorAll('[role="tab"]')).find((node) => labelOf(node).includes("Message mapping"));
  assert.ok(tab);
  tab.click();
  assert.equal(visibleAnswer(first), true);
  assert.equal(visibleAnswer(second), false);
  const third = await send("What about the ticket?", 3);
  assert.match(third, /Continuing from “Why keep the name\?”/);
  assert.equal(posts.length, 3);
  assert.deepEqual(preview.calls.map(({ selectedPassage, history }) => [selectedPassage, history.map(({ question }) => question)]), [
    ["Message mapping", []], ["HTTP contract", []], ["Message mapping", ["Why keep the name?"]],
  ]);
  assert.ok(preview.calls.every(({ sourceReply }) => sourceReply.includes("Moonpost design comparison")));
});

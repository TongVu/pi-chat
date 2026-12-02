import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { JSDOM } from "jsdom";
import { mountHelpers } from "../web/chat/helpers.js";

const html = `<main class="chat-page"><article id="conversation"><div id="response"></div><div id="conversation-controls"><div class="chat-heading" id="chat-heading"></div><section id="helpers-monitor" hidden><input id="helpers-enabled" type="checkbox"><button id="helpers-stop"></button><p id="helpers-status"></p><div id="helpers-cards" tabindex="0"></div></section></div><form id="chat-form"></form></article></main>`;
const snapshot = () => ({ revision: 1, enabled: false, canStop: false,
  models: [{ key: JSON.stringify(["openai", "gpt-6-luna"]), label: "Luna (openai)", efforts: ["medium", "high"] }, { key: JSON.stringify(["openai", "gpt-6-mini"]), label: "Mini (openai)", efforts: ["low", "high"] }],
  profiles: { scout: { model: JSON.stringify(["openai", "gpt-6-luna"]), effort: "high" }, verifier: { model: JSON.stringify(["openai", "gpt-6-luna"]), effort: "high" } },
  cards: { scout: { id: "scout", status: "ready", activity: [] }, verifier: { id: "verifier", status: "ready", activity: [] } } });

test("helper monitor keeps both idle pets visible and configures profiles with keyboard-safe picker", async () => {
  const dom = new JSDOM(html, { url: "http://localhost" });
  let state = snapshot(); const calls = []; let gets = 0;
  const api = async (_path, body) => { if (body) { calls.push(body); if (body.action === "toggle") state.enabled = body.enabled; if (body.action === "profile") state.profiles[body.id] = { model: body.model, effort: body.effort }; } else gets++; return structuredClone(state); };
  const ui = mountHelpers(dom.window, { api });
  await ui.refresh(true);
  const { document } = dom.window;
  assert.equal(document.querySelectorAll(".helper-card").length, 2);
  assert.deepEqual([...document.querySelectorAll(".helper-state")].map(x => x.textContent), ["Ready", "Ready"]);
  assert.deepEqual([...document.querySelectorAll(".chat-page article:not([hidden])")].map(node => node.id), ["conversation"], "helper pets must not inherit transcript article grid/subgrid placement");
  assert.deepEqual([...document.querySelectorAll(".helper-card")].map(node => node.tagName), ["DIV", "DIV"]);
  assert.match(document.querySelector(".helper-scout").textContent, /Scout/);
  assert.match(document.querySelector(".helper-verifier").textContent, /Verifier/);
  document.getElementById("helpers-enabled").click();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(calls.some(c => c.action === "toggle" && c.enabled));
  document.querySelectorAll(".helper-expand")[0].click(); await new Promise(resolve => setImmediate(resolve));
  const getsBeforeProfile = gets;
  const input = document.querySelector(".helper-scout [role=combobox]");
  input.focus(); input.value = "mini"; input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  assert.equal(document.querySelectorAll(".helper-scout [role=option]").length, 1);
  const enter = new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }); input.dispatchEvent(enter);
  assert.equal(enter.defaultPrevented, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(calls.some(c => c.action === "profile" && c.id === "scout" && c.model === JSON.stringify(["openai", "gpt-6-mini"])));
  assert.equal(gets, getsBeforeProfile, "profile POST response updates the monitor without a follow-up GET");
  assert.equal(document.activeElement?.dataset?.helperFocus, "scout-model", "profile update keeps focus in the model picker");
  assert.equal(document.querySelector(".helper-scout [aria-pressed=true]")?.textContent, "High");
  dom.window.close();
});

test("helper revision hints skip unchanged snapshots and fetch changed state", async () => {
  const dom = new JSDOM(html);
  const state = snapshot(); let gets = 0;
  const ui = mountHelpers(dom.window, { api: async () => { gets++; return structuredClone(state); } });
  await ui.refresh(true);
  await new Promise(resolve => setImmediate(resolve));
  const initialGets = gets;
  assert.ok(initialGets >= 1);
  await ui.refresh(state.revision);
  assert.equal(gets, initialGets, "unchanged helpersRevision avoids another API snapshot");
  state.revision++;
  state.cards.scout = { id: "scout", status: "working", activity: [] };
  await ui.refresh(state.revision);
  assert.equal(gets, initialGets + 1);
  assert.equal(dom.window.document.querySelector(".helper-scout .helper-state").textContent, "Working");
  dom.window.close();
});

test("concurrent helper revision refreshes coalesce and fetch the newest revision", async () => {
  const dom = new JSDOM(html);
  let state = snapshot(), gets = 0, finishDelayed;
  const ui = mountHelpers(dom.window, { api: async () => {
    gets++;
    if (gets === 2) return new Promise(resolve => { finishDelayed = resolve; });
    return structuredClone(state);
  } });
  await ui.refresh(true);
  await new Promise(resolve => setImmediate(resolve));
  const baseline = gets;
  state.revision = 2;
  const responseTwo = structuredClone(state);
  const first = ui.refresh(2);
  await new Promise(resolve => setImmediate(resolve));
  const concurrent = ui.refresh(3);
  assert.equal(gets, baseline + 1, "only one refresh is in flight");
  state.revision = 3;
  state.cards.scout = { id: "scout", status: "working", activity: [] };
  finishDelayed(responseTwo);
  await Promise.all([first, concurrent]);
  assert.equal(gets, baseline + 2, "a newer pending revision is fetched after the coalesced response");
  assert.equal(dom.window.document.querySelector(".helper-scout .helper-state").textContent, "Working");
  dom.window.close();
});

test("production transcript article rule remains scoped to transcript panes", async () => {
  const [css, helperCss] = await Promise.all([
    readFile(new URL("../web/style.css", import.meta.url), "utf8"),
    readFile(new URL("../web/chat/helpers.css", import.meta.url), "utf8"),
  ]);
  assert.match(css, /\.chat-page article:not\(\[hidden\]\)\s*\{[^}]*grid-template-rows:\s*subgrid/s);
  assert.match(css, /#conversation-controls:not\(\[hidden\]\)\s*\{[^}]*grid-row:\s*2/s);
  assert.match(css, /#response\s*\{\s*grid-row:\s*1/s);
  assert.match(css, /#chat-form\s*\{\s*grid-row:\s*3/s);
  assert.match(helperCss, /#helpers-cards\s*\{[^}]*max-height:\s*min\([^}]*overflow:\s*auto/s, "the independently focusable pet list is bounded and scrollable");
  assert.match(helperCss, /\.helpers-cards\s*\{[^}]*grid-template-columns:\s*repeat\(2/s, "desktop cards use a two-column layout");
  assert.match(helperCss, /@media\s*\(max-width:\s*760px\)\s*\{\s*\.helpers-cards\s*\{\s*grid-template-columns:\s*1fr/s, "narrow cards stack");
  const dom = new JSDOM(html);
  const ui = mountHelpers(dom.window, { api: async () => structuredClone(snapshot()) });
  await ui.refresh(true);
  for (const button of dom.window.document.querySelectorAll(".helper-expand")) button.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(dom.window.document.querySelectorAll(".helper-detail").length, 2, "both pets can be expanded together");
  assert.equal(dom.window.document.getElementById("helpers-cards").tabIndex, 0, "the bounded cards region is keyboard focusable");
  const placed = [...dom.window.document.querySelectorAll(".chat-page article:not([hidden])")];
  assert.deepEqual(placed.map(node => node.id), ["conversation"], "expanded helper cards stay out of the transcript-only CSS grid");
  dom.window.close();
});

test("helper cards render job state, bounded activity and findings as text; stop is exposed", async () => {
  const dom = new JSDOM(html, { url: "http://localhost" });
  const state = snapshot(); state.revision++; state.canStop = true; state.requestId = "turn-123";
  state.cards.scout = { id: "scout", status: "done", model: JSON.stringify(["openai", "gpt-6-luna"]), effort: "high", brief: "Inspect <source>", activity: [{ kind: "read", path: "src/a.ts" }], finding: "<b>not markup</b>" };
  const calls = [];
  const ui = mountHelpers(dom.window, { api: async (_path, body) => { if (body) calls.push(body); return structuredClone(state); } });
  await ui.refresh(true); const { document } = dom.window;
  assert.equal(document.getElementById("helpers-stop").hidden, false);
  document.getElementById("helpers-stop").click(); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.find(c => c.action === "stop"), { action: "stop", requestId: "turn-123" });
  document.querySelector(".helper-expand").click(); await ui.refresh(true);
  assert.ok(document.querySelector(".helper-scout [aria-label=\"Scout model\"]"), "settings remain available after a finished run");
  assert.match(document.querySelector(".helper-scout").textContent, /Finished/);
  assert.match(document.querySelector(".helper-scout").textContent, /src\/a.ts/);
  assert.equal(document.querySelector(".helper-scout .helper-text").textContent, "Inspect <source>");
  assert.equal(document.querySelector(".helper-scout .helper-text").tagName, "P");
  assert.equal(document.querySelector(".helper-scout .helper-text:last-of-type").textContent, "<b>not markup</b>");
  assert.equal(document.querySelector(".helper-scout .helper-text:last-of-type b"), null, "worker finding is rendered as text");
  dom.window.close();
});

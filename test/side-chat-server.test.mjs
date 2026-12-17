import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { startChatServer } from "../src/server.ts";
import { createPiSideCompletion } from "../src/side-chat.ts";

const assistant = (id, content) => ({ type: "message", id, message: { role: "assistant", stopReason: "stop", content } });
const rich = "## Routing 🌙 &amp; choice\n\n- First **Echo**\n  - Another Echo\n\n| Input | Output |\n| - | - |\n| Echo | `Echo` |\n";
const reply = assistant("reply", [{ type: "thinking", thinking: "UNSHARED THINKING" }, { type: "text", text: rich }]);
const user = { type: "message", id: "user", message: { role: "user", content: "UNSHARED MAIN PROMPT" } };
const anchorOf = (message, quote, from = 0) => {
  const start = message.text.indexOf(quote, from);
  assert.notEqual(start, -1, quote);
  return { responseId: message.id, start, end: start + quote.length, quote };
};

async function fixture(t, { complete, limits, ...options } = {}) {
  const state = { branch: [user, reply], session: "main-1", current: true, main: 0, team: 0, helpers: 0 };
  const listener = await startChatServer({ isCurrent: () => state.current, chat: {
    getBranch: () => state.branch, getSessionId: () => state.session, isIdle: () => true,
    onSend: () => { state.main++; },
    team: { snapshot: () => { state.team++; return {}; }, close() {} },
    helpers: { snapshot: () => { state.helpers++; return {}; } },
    completeSideChat: complete, sideChatLimits: limits,
    ...options,
  } });
  t.after(listener.close);
  const url = new URL(listener.url);
  const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: url.origin, "Content-Type": "application/json" };
  async function call(path, body, extra = {}, raw) {
    const response = await fetch(new URL(path, url), {
      method: body !== undefined || raw !== undefined ? "POST" : "GET", headers: { ...headers, ...extra }, body: raw ?? JSON.stringify(body),
    });
    return { status: response.status, result: await response.json() };
  }
  const read = () => call("/api/response");
  const post = (body, extra, raw) => call("/api/side-chat", body, extra, raw);
  return { ...listener, state, read, post };
}

const question = (anchor, requestId, text = "Please explain it") => ({ anchor, requestId, text });

test("Side chat only accepts authenticated same-origin requests for exact live assistant anchors", async (t) => {
  let calls = 0;
  const f = await fixture(t, { complete: async () => `Side answer ${++calls}` });
  const plain = await fixture(t);
  assert.equal(Object.hasOwn((await plain.read()).result, "sideChat"), false);
  const { result } = await f.read();
  assert.equal(result.protocol, 2);
  assert.equal(result.sideChat, true);
  const anchor = anchorOf(result.messages[1], "🌙 & choice");
  assert.equal(anchor.end - anchor.start, "🌙 & choice".length);
  const q = question(anchor, "valid");
  assert.equal((await f.post(q, { Authorization: "" })).status, 401);
  assert.equal((await f.post(q, { Origin: "http://example.com" })).status, 403);
  assert.equal((await f.post(q, { Origin: "" })).status, 403);
  assert.equal((await f.post(q, { "Content-Type": "text/plain" })).status, 403);
  assert.equal((await f.post(undefined, {}, "{")).status, 400);
  assert.equal((await f.post([])).status, 400);
  assert.equal((await f.post({ ...q, anchor: { ...anchor, quote: "moon & choice" } })).status, 400);
  assert.equal((await f.post({ ...q, anchor: { ...anchor, end: 10000 } })).status, 400);
  assert.equal((await f.post(question(anchorOf(result.messages[0], "MAIN PROMPT"), "user"))).status, 404);
  assert.equal((await f.post({ ...q, anchor: { ...anchor, responseId: "saved-reply" } })).status, 404);
  assert.equal(calls, 0);
  assert.deepEqual(await f.post(q), { status: 200, result: { answer: "Side answer 1" } });
});

test("Production side completion uses configured Pi transport and isolated successful thread history", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-side-chat-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: join(dir, "models.json") });
  const faux = fauxProvider({ provider: "pi-side-chat-test", models: [{ id: "unused" }, { id: "selected" }] });
  runtime.registerNativeProvider({ ...faux.provider, auth: { apiKey: {
    name: "Synthetic side auth", resolve: async ({ credential }) => credential?.key && ({ auth: { apiKey: credential.key } }),
  } } });
  await runtime.setRuntimeApiKey(faux.provider.id, "synthetic-side-auth");
  const calls = [];
  const respond = (context, options, _state, model) => {
    calls.push({ context, options, model });
    return fauxAssistantMessage(`Offline answer ${calls.length}`);
  };
  faux.setResponses(Array.from({ length: 4 }, () => respond));
  const complete = createPiSideCompletion({ model: faux.getModel("selected"), modelRegistry: new ModelRegistry(runtime) });
  const f = await fixture(t, { complete });
  const sibling = await fixture(t, { complete, getSessionId: () => "main-2" });
  const before = structuredClone(f.state.branch);
  const { result } = await f.read();
  const message = result.messages[1];
  const a = anchorOf(message, "Echo");
  const b = anchorOf(message, "Echo", a.end);
  assert.notEqual(a.start, b.start);
  assert.equal((await f.post({ ...question(a, "forged"), history: [{ answer: "FORGED HISTORY" }], sessionId: "main-2" })).status, 400);
  assert.equal(calls.length, 0);
  assert.deepEqual(await f.post(question(a, "a", "Delegate this and edit the project.")), { status: 200, result: { answer: "Offline answer 1" } });
  assert.equal((await f.post(question(b, "b", "Why the other Echo?"))).status, 200);
  assert.equal((await f.post(question(a, "a-next", "How does that follow?"))).status, 200);
  assert.equal((await sibling.post(question(a, "a", "Fresh chat"))).status, 200);
  for (const { context, options, model } of calls) {
    assert.equal(model.id, "selected");
    assert.equal(options.apiKey, "synthetic-side-auth");
    assert.equal(options.sessionId, undefined);
    assert.equal(options.cacheRetention, "none");
    assert.ok(!context.tools?.length);
    assert.ok(context.messages.every((message) => !message.toolsAdded?.length));
    const evidence = JSON.stringify(context);
    assert.match(evidence, /selectedPassage/);
    assert.match(evidence, /Routing 🌙/);
    assert.doesNotMatch(evidence, /UNSHARED|FORGED/);
  }
  const [aCall, bCall, aNext, other] = calls.map(({ context }) => JSON.stringify(context));
  assert.match(aCall, /Delegate this and edit the project/);
  const groundedAt = ({ context }) => context.messages.find(({ role }) => role === "user").content.split("\n\nQuestion:")[0];
  assert.equal(JSON.parse(groundedAt(calls[0])).renderedLocation.start, a.start);
  assert.equal(JSON.parse(groundedAt(calls[1])).renderedLocation.start, b.start);
  assert.match(aNext, /Delegate this and edit the project/);
  assert.match(aNext, /Offline answer 1/);
  assert.match(aNext, /How does that follow/);
  assert.doesNotMatch(aNext, /Offline answer 2|Why the other Echo/);
  for (const s of [bCall, other]) assert.doesNotMatch(s, /Delegate this|Offline answer/);
  assert.deepEqual(f.state.branch, before);
  assert.equal(f.state.session, "main-1");
  assert.deepEqual([f.state.main, f.state.team, f.state.helpers], [0, 0, 0]);
  assert.deepEqual((await f.read()).result.messages, result.messages);
});

test("Side requests deduplicate delivery and recover from failure and timeout without duplicate turns", async (t) => {
  const held = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const calls = [];
  const seen = new Set();
  const f = await fixture(t, { limits: { timeoutMs: 1000 }, complete: async (input) => {
    calls.push(input);
    const firstAttempt = !seen.has(input.question);
    seen.add(input.question);
    if (input.question === "Held") { entered.resolve(); return held.promise; }
    if (firstAttempt && input.question === "Failure") throw new Error("Private provider details");
    if (firstAttempt && input.question === "Timeout") return new Promise(() => {});
    return `Answer to ${input.question}`;
  } });
  const message = (await f.read()).result.messages[1];
  const a = anchorOf(message, "Echo");
  const b = anchorOf(message, "Echo", a.end);
  const q = question(a, "original", "Held");
  const first = f.post(q);
  await entered.promise;
  const second = f.post(q);
  assert.equal((await f.post({ ...q, text: "Different payload" })).status, 409);
  assert.equal((await f.post(question(a, "busy", "A concurrent question"))).status, 409);
  assert.equal((await f.post(question(b, "other-topic", "Independent"))).status, 200);
  f.state.branch = [...f.state.branch, assistant("main-append", "An unrelated Main answer")];
  held.resolve("First answer");
  const success = { status: 200, result: { answer: "First answer" } };
  assert.deepEqual(await first, success);
  assert.deepEqual(await second, success);
  assert.deepEqual(await f.post(q), success);
  assert.equal(calls.filter(({ question }) => question === "Held").length, 1);
  const failQ = question(a, "fail", "Failure");
  const failed = await f.post(failQ);
  assert.equal(failed.status, 502);
  assert.match(failed.result.error, /retry/i);
  assert.doesNotMatch(failed.result.error, /Private/);
  assert.deepEqual(await f.post(failQ), failed);
  assert.equal((await f.post(question(a, "timeout", "Timeout"))).status, 504);
  assert.equal(calls.find(({ question }) => question === "Timeout").signal.aborted, true);
  assert.equal((await f.post(question(a, "fresh-failure", "Failure"))).status, 200);
  assert.deepEqual(calls.at(-1).history, [{ question: "Held", answer: "First answer" }]);
  assert.equal((await f.post(question(a, "fresh-timeout", "Timeout"))).status, 200);
  assert.equal((await f.post(question(a, "followup", "And then?"))).status, 200);
  assert.deepEqual(calls.at(-1).history, [
    { question: "Held", answer: "First answer" }, { question: "Failure", answer: "Answer to Failure" },
    { question: "Timeout", answer: "Answer to Timeout" },
  ]);
});

test("Side completion enforces explicit limits and discards stale or closed listener results", async (t) => {
  const calls = [];
  const limit = await fixture(t, { limits: { question: 18, quote: 6, context: 900, answer: 12 }, complete: async (input) => {
    calls.push(input);
    return input.question === "Too verbose" ? "a".repeat(13) : "Okay";
  } });
  limit.state.branch.push(assistant("long", "Long source ".repeat(100)));
  const [a, long] = (await limit.read()).result.messages.slice(1);
  const anchor = anchorOf(a, "Echo");
  assert.equal((await limit.post(question(anchor, "input", "a".repeat(19)))).status, 413);
  assert.equal((await limit.post(question(anchorOf(a, "choice" + "\n"), "quote"))).status, 413);
  assert.equal((await limit.post(question(anchorOf(long, "Long"), "context"))).status, 413);
  assert.equal((await limit.post(undefined, {}, JSON.stringify("x".repeat(82_000)))).status, 413);
  assert.equal(calls.length, 0);
  const tooLong = await limit.post(question(anchor, "output", "Too verbose"));
  assert.equal(tooLong.status, 422);
  assert.match(tooLong.result.error, /12 characters/);
  assert.equal((await limit.post(question(anchor, "output-retry", "Briefly"))).status, 200);
  assert.deepEqual(calls.at(-1).history, []);

  for (const invalidate of ["branch", "session", "current", "closed"]) {
    const ready = Promise.withResolvers(), late = Promise.withResolvers();
    const history = [];
    let signal;
    const f = await fixture(t, { complete: (input) => {
      history.push(input.history);
      if (input.question !== "Hold") return "Fresh answer";
      signal = input.signal;
      ready.resolve();
      return late.promise; // Intentionally ignores abort.
    } });
    f.state.branch = [user, reply, assistant("old-tip", "The original branch after the shared source.")];
    const a = anchorOf((await f.read()).result.messages[1], "Echo");
    const pending = f.post(question(a, "stale", "Hold"));
    const outcome = pending.catch((error) => ({ disconnected: error instanceof Error }));
    await ready.promise;
    if (invalidate === "branch") f.state.branch = [user, reply, assistant("sibling", "A different branch with the source still present.")];
    else if (invalidate === "session") f.state.session = "main-2";
    else if (invalidate === "current") f.state.current = false;
    else f.close();
    late.resolve("Must never publish");
    const discarded = await outcome;
    if (invalidate === "closed") {
      assert.equal(signal.aborted, true);
      assert.equal(discarded.disconnected || discarded.status === 410, true);
    } else {
      assert.equal(discarded.status, 410);
      assert.doesNotMatch(JSON.stringify(discarded.result), /Must never publish/);
      f.state.session = "main-1";
      f.state.branch = [user, reply];
      f.state.current = true;
      assert.equal((await f.post(question(a, "fresh", "Fresh"))).status, 200);
      assert.deepEqual(history.at(-1), []);
    }
  }
});

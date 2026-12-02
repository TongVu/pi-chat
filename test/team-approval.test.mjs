import test from "node:test";
import assert from "node:assert/strict";
import { requestTeamApproval } from "../src/team-approval.ts";

function terminal(rows) {
  const tui = { terminal: { rows }, requestRender() {} };
  let component;
  const ui = { custom(factory) {
    return new Promise(resolve => {
      component = factory(tui, { fg: (_color, text) => text }, { matches: (key, binding) => key === binding }, result => {
        component.dispose();
        resolve(result);
      });
    });
  } };
  return { ui, tui, get component() { return component; } };
}

const plans = Array.from({ length: 12 }, (_, i) => ({ check: {
  id: `check-${i}`, observe: `Observation ${i}: ${"long fixture ".repeat(12)}`, expected: `Expected ${i}: ${"result ".repeat(16)}`,
}, executable: "/trusted/node", args: ["--test", `/candidate/fixture-${i}.test.mjs`, `literal\u001b\n雪-${i}`] }));

test("long Teams approval stays within the terminal and exposes exact commands by scrolling", async () => {
  const view = terminal(12);
  const approval = requestTeamApproval(view.ui, "/isolated/candidate", "candidate-id", plans);
  const reached = [];
  let previousStart = 0;
  const width = 43;
  for (;;) {
    const screen = view.component.render(width);
    assert.ok(screen.length <= view.tui.terminal.rows - 3);
    assert.ok(screen.every(line => line.length <= width));
    assert.match(screen[0], /Run Teams verification tests/);
    assert.equal(screen.at(-1), "A Approve | Esc Cancel");
    const start = Number(screen.at(-2).split("-")[0]);
    if (start === previousStart) break;
    previousStart = start;
    screen.slice(1, -2).forEach((line, index) => { reached[start - 1 + index] = line; });
    view.component.handleInput("tui.select.pageDown");
  }
  const details = reached.join("");
  assert.match(details, /not a sandbox/);
  assert.ok(details.includes("/isolated/candidate"));
  assert.ok(details.includes("candidate-id"));
  assert.ok(details.includes('Arguments: ["--test","/candidate/fixture-11.test.mjs","literal\\u001b\\n\\u96ea-11"]'));
  view.tui.terminal.rows = 9;
  assert.ok(view.component.render(24).length <= 6, "the panel still fits after a resize");
  view.component.handleInput("a");
  assert.equal(await approval, true);
});

test("Teams approval requires the approval key and fails closed on cancel, timeout or abort", async () => {
  const cancelView = terminal(12);
  const cancelled = requestTeamApproval(cancelView.ui, ".", "id", plans);
  cancelView.component.render(40);
  let settled = false;
  void cancelled.then(() => { settled = true; });
  cancelView.component.handleInput("\r");
  await Promise.resolve();
  assert.equal(settled, false, "Enter does not approve by default");
  cancelView.component.handleInput("tui.select.cancel");
  assert.equal(await cancelled, false);
  const timeoutView = terminal(12);
  assert.equal(await requestTeamApproval(timeoutView.ui, ".", "id", plans, undefined, 1), false);
  const abortView = terminal(12);
  const controller = new AbortController();
  const aborted = requestTeamApproval(abortView.ui, ".", "id", plans, controller.signal);
  controller.abort();
  assert.equal(await aborted, false);
  assert.equal(await requestTeamApproval({}, ".", "id", plans, controller.signal), false);
});

import test from "node:test";
import assert from "node:assert/strict";
import { parseCodexQuota } from "../src/codex-quota.ts";

const fiveHour = { windowDurationMins: 300, usedPercent: 39.4, resetsAt: 1_800_000_000 };
const weekly = { windowDurationMins: 10_080, usedPercent: 100, resetsAt: 1_800_500_000 };

test("Codex quota windows are matched by duration rather than slot", () => {
  for (const [primary, secondary] of [[fiveHour, weekly], [weekly, fiveHour]]) {
    assert.deepEqual(parseCodexQuota({ limitId: "codex", primary, secondary }), {
      fiveHour: { left: 61, resetsAt: fiveHour.resetsAt },
      weekly: { left: 0, resetsAt: weekly.resetsAt },
    });
  }
});

test("an invalid or missing quota window does not hide the other", () => {
  const result = parseCodexQuota({ primary: { ...fiveHour, usedPercent: -1 }, secondary: { ...weekly, resetsAt: -1 } });
  assert.equal(result.fiveHour, undefined);
  assert.deepEqual(result.weekly, { left: 0, resetsAt: undefined });
  assert.equal(parseCodexQuota({ primary: fiveHour }).weekly, undefined);
  assert.equal(parseCodexQuota({ primary: { ...weekly, windowDurationMins: 1440 } }), undefined);
  assert.equal(parseCodexQuota({ limitId: "other", primary: weekly }), undefined);
});

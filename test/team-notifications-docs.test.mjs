import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("Teams documentation states Safari notification prerequisites and delivery limits", async () => {
  const readme = (await readFile(new URL("../README.md", import.meta.url), "utf8")).replace(/\s+/g, " ");
  for (const phrase of ["Agents → Team", "System Settings → Notifications", "secure context", "local origin", "origin", "connected", "Background-tab throttling", "There is no Web Push", "page/browser closes", "not native Safari/macOS verification", "has not been verified here"]) {
    assert.ok(readme.includes(phrase), `README documents ${phrase}`);
  }
});

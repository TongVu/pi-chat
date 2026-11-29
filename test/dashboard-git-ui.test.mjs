import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("Project Git uses single-action branch results and contains long refs and diffs", async () => {
  const [html, js, css] = await Promise.all([
    readFile(new URL("../web/dashboard.html", import.meta.url), "utf8"),
    readFile(new URL("../web/dashboard.js", import.meta.url), "utf8"),
    readFile(new URL("../web/dashboard.css", import.meta.url), "utf8"),
  ]);
  assert.match(html, /id="git-branch-search"/);
  assert.match(html, /id="git-branch-results"/);
  assert.doesNotMatch(html, /id="git-branch"|<select/);
  assert.match(js, /label: "Local"/);
  assert.match(js, /label: "Remote-tracking"/);
  assert.match(js, /toLocaleLowerCase\(\)\.includes\(query\)/);
  assert.match(html, /id="git-branch-copy-current"/);
  assert.match(js, /gitButton\(record\.name, "git-branch-choice"\)/);
  assert.match(js, /choice\.setAttribute\("aria-label", record\.name\)/);
  assert.match(js, /copyable: repo\.state === "unborn" && !!repo\.current/);
  assert.match(js, /matches\.length === 1/);
  assert.match(js, /event\.isComposing \|\| event\.keyCode === 229/);
  assert.doesNotMatch(js, /git-branch-view|git-branch-copy"/);
  assert.match(js, /chat\.detached \? `detached HEAD/);
  assert.match(js, /if \(repo\.detached \|\| repo\.state === "unborn"\)/);
  assert.match(js, /\{ chatScope \}/);
  assert.match(js, /Active chat worktree:/);
  assert.match(css, /grid-template-columns: minmax\(0, \.95fr\) minmax\(0, 1\.05fr\)/);
  assert.match(css, /\.git-diff \{[^}]*overflow: auto/s);
  assert.match(css, /\.git-branch-options \{[^}]*max-height/s);
  assert.match(css, /@media \(max-width: 700px\)/);
  assert.match(html, /class="top-heading"/);
  assert.match(css, /\.top-heading \{ flex: 1 1 18rem; min-width: 0; \}/);
  assert.match(css, /\.dashboard-tools \{[^}]*margin-inline-start: auto/s);
  assert.match(css, /\.top-heading #project-path \{[^}]*overflow-wrap: anywhere/s);
  assert.match(css, /\.top \{[^}]*flex-wrap: wrap/s);
});

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { kittyDashboardTarget, canStartQuickReview, startVerifyChat } from "../src/resume-chat.ts";
import { reviewQuery, reviewScope } from "../src/review-repo.ts";
import { startDashboard } from "../src/dashboard.ts";

async function fixture(t) {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "pi-quick-review-")));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, "primary"), worktree = join(parent, "selected-worktree");
  await mkdir(root);
  const git = (...args) => execFileSync("/usr/bin/git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  git("init", "-b", "main"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.invalid");
  await writeFile(join(root, "base.txt"), "base\n"); git("add", "base.txt"); git("commit", "-m", "base");
  const base = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", base);
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git("worktree", "add", "-b", "feature", worktree);
  await writeFile(join(worktree, "committed.txt"), "feature marker\n");
  execFileSync("/usr/bin/git", ["add", "committed.txt"], { cwd: worktree });
  execFileSync("/usr/bin/git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "feature"], { cwd: worktree });
  const merge = execFileSync("/usr/bin/git", ["merge-base", "HEAD", "origin/HEAD"], { cwd: worktree, encoding: "utf8" }).trim();
  const stagedPatch = "staged marker";
  await writeFile(join(worktree, "staged.txt"), `${stagedPatch}\n`); execFileSync("/usr/bin/git", ["add", "staged.txt"], { cwd: worktree });
  await writeFile(join(worktree, "base.txt"), "unstaged marker\n");
  await writeFile(join(worktree, "new.txt"), "new marker\n");
  await writeFile(join(worktree, "ignored.txt"), "ignored marker\n");
  await writeFile(join(worktree, ".gitignore"), "ignored.txt\n");
  const outside = join(parent, "outside.txt"); await writeFile(outside, "outside marker\n");
  return { parent, root, worktree, base, merge, outside };
}

test("Quick reviews the card worktree with the existing comparison and restricted launch", { skip: process.platform === "win32" }, async (t) => {
  const { parent, root, worktree, merge } = await fixture(t);
  const scope = await reviewScope(worktree);
  assert.equal(scope.root, worktree);
  assert.equal(scope.ref, "origin/main");
  assert.equal(scope.base, merge);
  const staged = await reviewQuery(worktree, "diff", "staged.txt");
  const unstaged = await reviewQuery(worktree, "diff", "base.txt");
  const added = await reviewQuery(worktree, "read", "new.txt");
  assert.match(staged, /staged marker/);
  assert.match(unstaged, /unstaged marker/);
  assert.match(added, /new marker/);
  assert.equal(await reviewQuery(worktree, "read", "ignored.txt").then(() => "included", () => "excluded"), "excluded");
  await assert.rejects(reviewQuery(worktree, "read", "../outside.txt"));

  const bin = join(parent, "bin"); await mkdir(bin);
  const pi = join(bin, "pi"), kitty = join(bin, "kitty"), argsPath = join(parent, "kitty-args");
  await writeFile(pi, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  await writeFile(kitty, '#!/bin/sh\nprintf "%s\\0" "$@" > "$QUICK_ARGS"\n', { mode: 0o700 });
  const originalPath = process.env.PATH, originalArgs = process.env.QUICK_ARGS, originalKittyConfig = process.env.KITTY_CONFIG_DIRECTORY;
  process.env.PATH = `${bin}${delimiter}/usr/bin:/bin`; process.env.QUICK_ARGS = argsPath; process.env.KITTY_CONFIG_DIRECTORY = parent;
  try { await startVerifyChat(worktree, "Selected fixture", "/synthetic/extension.ts", parent, { socket: "unix:/synthetic/kitty.sock", windowId: "7" }); }
  finally {
    if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
    if (originalArgs === undefined) delete process.env.QUICK_ARGS; else process.env.QUICK_ARGS = originalArgs;
    if (originalKittyConfig === undefined) delete process.env.KITTY_CONFIG_DIRECTORY; else process.env.KITTY_CONFIG_DIRECTORY = originalKittyConfig;
  }
  const args = (await readFile(argsPath)).toString().split("\0");
  assert.ok(args.includes("--cwd") && args[args.indexOf("--cwd") + 1] === worktree);
  assert.ok(args.some(arg => arg.startsWith("Independent, read-only review") && arg.includes(`Base: origin/main (${merge.slice(0, 12)})`)));
  for (const capability of ["review_repo"]) assert.ok(args.includes(capability));
  for (const forbidden of ["--session", "--fork", "--tools", "bash", "edit", "test"]) {
    if (forbidden === "--tools") assert.equal(args[args.indexOf(forbidden) + 1], "review_repo");
    else assert.equal(args.includes(forbidden), false);
  }
  execFileSync("/usr/bin/git", ["symbolic-ref", "--delete", "refs/remotes/origin/HEAD"], { cwd: root });
  assert.equal((await reviewScope(worktree)).ref, "main", "main is selected after local origin/HEAD is removed");
  execFileSync("/usr/bin/git", ["checkout", "-b", "master"], { cwd: root });
  execFileSync("/usr/bin/git", ["branch", "-D", "main"], { cwd: root, stdio: "ignore" });
  assert.equal((await reviewScope(worktree)).ref, "master", "master is selected after main is removed");
  execFileSync("/usr/bin/git", ["checkout", "--detach"], { cwd: root, stdio: "ignore" });
  execFileSync("/usr/bin/git", ["branch", "-D", "master"], { cwd: root, stdio: "ignore" });
  assert.equal((await reviewScope(worktree)).ref, "HEAD", "HEAD is the final fallback");
});

test("Quick preserves macOS Terminal and qualifying Linux Kitty availability", async (t) => {
  const { parent, root, worktree } = await fixture(t);
  assert.notEqual(root, worktree, "the dashboard host and selected card are distinct synthetic worktrees");
  const pi = join(parent, "pi"); await writeFile(pi, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  const target = kittyDashboardTarget({ KITTY_WINDOW_ID: "8", KITTY_LISTEN_ON: "unix:/run/user/1/kitty" });
  assert.ok(target);
  assert.equal(canStartQuickReview("darwin", undefined), true);
  assert.equal(canStartQuickReview("linux", target), true);
  assert.equal(canStartQuickReview("linux", undefined), false);
  for (const env of [
    { SSH_CONNECTION: "remote" }, { TMUX: "session" }, { STY: "screen" },
    { KITTY_WINDOW_ID: "0" }, { KITTY_WINDOW_ID: "8", KITTY_LISTEN_ON: "tcp:localhost:9" },
  ]) {
    assert.equal(kittyDashboardTarget({ KITTY_WINDOW_ID: "8", KITTY_LISTEN_ON: "unix:/run/user/1/kitty", ...env }), undefined);
  }
  assert.equal(canStartQuickReview("win32", target), false);
  assert.equal(canStartQuickReview("freebsd", target), false);
  const terminalCalls = [], kittyCalls = [];
  const originalPath = process.env.PATH;
  process.env.PATH = `${parent}${delimiter}/usr/bin:/bin`;
  try {
    if (canStartQuickReview("darwin")) await startVerifyChat(worktree, "Fixture", "/synthetic/extension.ts", parent, undefined, { terminal: async args => terminalCalls.push(args) });
    if (canStartQuickReview("linux", target)) await startVerifyChat(worktree, "Fixture", "/synthetic/extension.ts", parent, target, { kitty: async (...args) => kittyCalls.push(args) });
  } finally { if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath; }
  assert.equal(terminalCalls.length, 1);
  assert.ok(terminalCalls[0][2].includes(`cd -- '${worktree}'`), "macOS launch routes through the Terminal command spy in the selected worktree");
  assert.equal(kittyCalls.length, 1);
  assert.equal(kittyCalls[0][0], worktree);
  assert.deepEqual(kittyCalls[0][4], target);
  assert.ok(canStartQuickReview("linux", target));

  for (const [platform, kitty, available] of [["darwin", undefined, true], ["linux", target, true], ["linux", undefined, false], ["win32", target, false]]) {
    const capable = canStartQuickReview(platform, kitty);
    const routeCalls = [];
    const session = { id: `quick-${platform}-${available}`, cwd: worktree, path: "/synthetic/quick-transcript.jsonl", name: "Quick route fixture", modified: new Date() };
    const dashboard = await startDashboard({
      readQuota: async () => undefined,
      project: root, list: async () => [session], presenceDir: join(parent, `presence-${platform}-${String(available)}`),
      ownerDir: join(parent, `owners-${platform}-${String(available)}`), bookmarkDir: join(parent, `bookmarks-${platform}-${String(available)}`),
      verifyChat: capable ? async (...args) => { routeCalls.push(args); } : undefined,
    });
    try {
      const url = new URL(dashboard.url), token = url.hash.slice(1);
      const headers = { Authorization: `Bearer ${token}`, Origin: url.origin, "Content-Type": "application/json" };
      const state = await (await fetch(`${url.origin}/api/dashboard`, { headers })).json();
      assert.equal(Boolean(state.sessions[0].canVerify), available, `${platform} capability is reflected by the production card route`);
      const response = await fetch(`${url.origin}/api/session/verify`, { method: "POST", headers, body: JSON.stringify({ id: session.id }) });
      assert.equal(response.status, available ? 202 : 501, `${platform} Quick endpoint preserves its availability response`);
      assert.equal(routeCalls.length, available ? 1 : 0, `${platform} route invokes only the injected launch spy`);
      if (available) assert.deepEqual(routeCalls[0], [worktree, session.name]);
    } finally { await dashboard.close(); }
  }
});

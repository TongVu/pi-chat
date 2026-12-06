import test from "node:test";
import assert from "node:assert/strict";
import { constants } from "node:fs";
import { access, mkdtemp, mkdir, realpath, rename, rm, stat, symlink, writeFile, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startDashboard } from "../src/dashboard.ts";

const darwinReader = new URL("../src/native/dashboard-git-read-darwin", import.meta.url);
const hasDarwinReader = process.platform === "darwin" && await access(darwinReader, constants.X_OK).then(() => true, () => false);
const canReadLive = process.platform === "linux" || hasDarwinReader;

async function run(cwd, ...args) {
  return new Promise((resolve, reject) => {
    const p = spawn("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
    let stdout = "", stderr = "";
    p.stdout.on("data", chunk => stdout += chunk); p.stderr.on("data", chunk => stderr += chunk);
    p.once("error", reject); p.once("close", (code) => code === 0 ? resolve(stdout.trim()) : reject(new Error(`git ${args.join(" ")} failed: ${stderr}`)));
  });
}
test("Worktree labels are explicit and the dashboard only suggests non-forced removal for eligible clean checkouts", { skip: process.platform === "win32" }, async t => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "pi-dashboard-worktree-labels-")));
  const project = join(base, "Project");
  const linked = join(base, "O'Brien checkout");
  const detached = join(base, "opaque");
  await mkdir(project);
  t.after(() => rm(base, { recursive: true, force: true }));
  await run(project, "init", "-b", "main");
  await run(project, "config", "user.name", "Fixture Author");
  await run(project, "config", "user.email", "fixture@example.test");
  await writeFile(join(project, "tracked"), "original\n");
  await writeFile(join(project, ".gitignore"), "ignored\n");
  await run(project, "add", "."); await run(project, "commit", "-m", "Fixture");
  await run(project, "worktree", "add", "-b", "Task/Review", linked);
  await run(project, "worktree", "add", "--detach", detached);
  await run(project, "config", "--local", "branch.Task/Review.description", "Review the feature\nLonger internal notes");
  await run(project, "config", "--local", `pi-chat-worktree.${detached}.name`, "Explicit detached task");
  await run(project, "config", "--local", `pi-chat-worktree.${detached}.description`, "Review layout options");
  let sessions = [];
  const dashboard = await startDashboard({ project, list: async () => sessions,
    presenceDir: join(base, "live"), ownerDir: join(base, "owners"), bookmarkDir: join(base, "bookmarks") });
  t.after(() => dashboard.close());
  const url = new URL(dashboard.url);
  const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: url.origin, "Content-Type": "application/json" };
  async function call(action, worktree) {
    const response = await fetch(`${url.origin}/api/dashboard/git`, { method: "POST", headers,
      body: JSON.stringify({ cwd: project, action, worktree }) });
    const body = await response.json();
    return { status: response.status, body };
  }
  const listing = (await call("worktrees")).body.worktrees;
  assert.deepEqual(listing.find(item => item.path === detached), { path: detached, primary: false, taskName: "Explicit detached task", description: "Review layout options" });
  assert.equal(listing.find(item => item.path === linked).description, "Review the feature");
  const suggestion = async worktree => {
    const result = await call("worktree-status", worktree);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body.removalFrom;
  };
  assert.equal(await suggestion(linked), project);
  assert.equal(await suggestion(project), undefined);
  assert.equal(await suggestion(detached), undefined);
  await run(project, "worktree", "lock", linked);
  assert.equal(await suggestion(linked), undefined);
  await run(project, "worktree", "unlock", linked);
  await writeFile(join(linked, "ignored"), "keep me\n");
  assert.equal(await suggestion(linked), undefined);
  await rm(join(linked, "ignored"));
  for (const flag of ["assume-unchanged", "skip-worktree"]) {
    await run(linked, "update-index", `--${flag}`, "tracked");
    await writeFile(join(linked, "tracked"), "hidden changes\n");
    assert.equal(await suggestion(linked), undefined);
    await run(linked, "update-index", `--no-${flag}`, "tracked");
  }
  assert.equal(await suggestion(linked), undefined, "ordinary unstaged changes suppress the command");
  await writeFile(join(linked, "tracked"), "original\n");
  const nested = join(linked, "nested"); await mkdir(nested);
  sessions = [{ id: "saved-chat", cwd: nested }];
  assert.equal(await suggestion(linked), undefined, "a known chat inside the worktree suppresses the command");
  assert.equal((await call("worktree-remove", linked)).status, 400, "there is no removal endpoint");
  assert.equal(await readFile(join(linked, "tracked"), "utf8"), "original\n");
  assert.ok((await run(project, "worktree", "list", "--porcelain")).includes(`worktree ${linked}`));
});

test("Dashboard Git graph reads committed topology and diffs without changing the worktree or checkout", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "pi-dashboard-git-")); const repo = join(base, "Project 42 With Spaces"); const outside = join(base, "outside");
  await mkdir(repo); await mkdir(outside);
  const canonicalRepo = await realpath(repo);
  const dashboard = await startDashboard({ list: async () => [{ id: "s", cwd: repo, path: "", name: "Repo" }, { id: "n", cwd: outside, path: "", name: "Non-repository" }], presenceDir: join(base, "live"), ownerDir: join(base, "owners"), bookmarkDir: join(base, "bookmarks") });
  t.after(async () => { dashboard.close(); await rm(base, { recursive: true, force: true }); });
  await run(repo, "init", "-b", "main"); await run(repo, "config", "user.name", "Fixture Author"); await run(repo, "config", "user.email", "fixture@example.test");
  await writeFile(join(repo, "root.txt"), "initial\n"); await run(repo, "add", "root.txt"); await run(repo, "commit", "-m", "Initial commit");
  const initial = await run(repo, "rev-parse", "HEAD");
  await run(repo, "branch", "topic"); await writeFile(join(repo, "root.txt"), "main change\n"); await run(repo, "commit", "-am", "Main change");
  await run(repo, "checkout", "topic"); await writeFile(join(repo, "topic file.txt"), "topic\n"); await run(repo, "add", "topic file.txt"); await run(repo, "commit", "-m", "Topic change");
  await run(repo, "checkout", "main"); await run(repo, "merge", "--no-ff", "topic", "-m", "Merge topic");
  const linked = join(base, "Chat Linked Worktree");
  await run(repo, "worktree", "add", linked, "topic");
  const canonicalLinked = await realpath(linked);
  await mkdir(join(linked, "nested"));
  await run(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  const beforeHead = await readFile(join(repo, ".git", "HEAD"), "utf8");
  const url = new URL(dashboard.url); const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: url.origin, "Content-Type": "application/json" };
  const call = async (body) => { const r = await fetch(url.origin + "/api/dashboard/git", { method: "POST", headers, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
  const repoResult = await call({ action: "repo", cwd: repo }); assert.equal(repoResult.status, 200); assert.equal(repoResult.body.state, "ready");
  assert.ok(repoResult.body.branches.some(b => b.kind === "remote" && b.name === "origin/main"));
  assert.equal(repoResult.body.branches.find(b => b.name === "main").current, true);
  const scopedUrl = new URL(dashboard.scopedUrl(repo, () => true));
  const scopedCall = async body => {
    const response = await fetch(scopedUrl.origin + "/api/dashboard/git", { method: "POST", headers,
      body: JSON.stringify({ ...body, chatScope: scopedUrl.searchParams.get("chatScope") }) });
    return { status: response.status, body: await response.json() };
  };
  const scopedRepo = await scopedCall({ action: "repo", cwd: repo });
  assert.equal(scopedRepo.body.checkout.path, canonicalRepo);
  assert.deepEqual(scopedRepo.body.chatWorktree, { path: canonicalRepo, branch: "main", detached: false });
  assert.equal(scopedRepo.body.defaultBranch, scopedRepo.body.branches.find(b => b.name === "main").key);
  const linkedScope = new URL(dashboard.scopedUrl(join(linked, "nested"), () => true));
  const linkedResponse = await fetch(linkedScope.origin + "/api/dashboard/git", { method: "POST", headers,
    body: JSON.stringify({ action: "repo", cwd: repo, chatScope: linkedScope.searchParams.get("chatScope") }) });
  const linkedRepo = await linkedResponse.json();
  assert.deepEqual(linkedRepo.chatWorktree, { path: canonicalLinked, branch: "topic", detached: false });
  assert.equal(linkedRepo.checkout.path, canonicalRepo, "the primary checkout stays distinct from a linked chat worktree");
  assert.equal(linkedRepo.defaultBranch, linkedRepo.branches.find(b => b.name === "topic").key);
  const linkedHead = await run(linked, "rev-parse", "HEAD");
  await run(linked, "checkout", "--detach", linkedHead);
  const detachedScope = new URL(dashboard.scopedUrl(linked, () => true));
  const detachedResponse = await fetch(detachedScope.origin + "/api/dashboard/git", { method: "POST", headers,
    body: JSON.stringify({ action: "repo", cwd: repo, chatScope: detachedScope.searchParams.get("chatScope") }) });
  const detachedChat = await detachedResponse.json();
  assert.equal(detachedChat.chatWorktree.detached, true);
  assert.equal(detachedChat.chatWorktree.head, linkedHead.slice(0, 12));
  assert.equal(detachedChat.defaultView !== null, true, "selected-project history supplies the default view when the chat checkout is detached");
  assert.equal(detachedChat.defaultBranch, detachedChat.branches.find(b => b.name === "main").key, "detached chat context preserves the selected project's branch fallback");
  const detachedChatHistory = await fetch(detachedScope.origin + "/api/dashboard/git", { method: "POST", headers,
    body: JSON.stringify({ action: "history", cwd: repo, snapshot: detachedChat.snapshot, view: detachedChat.defaultView,
      chatScope: detachedScope.searchParams.get("chatScope") }) });
  assert.equal((await detachedChatHistory.json()).commits[0].subject, "Merge topic", "detached chat context does not redirect the selected project history");
  const history = await call({ action: "history", cwd: repo, snapshot: repoResult.body.snapshot, branch: repoResult.body.defaultBranch });
  assert.equal(history.body.commits[0].subject, "Merge topic"); assert.equal(history.body.commits[0].parents.length, 2);
  const mergeCommit = history.body.commits[0];
  const files = await call({ action: "files", cwd: repo, snapshot: repoResult.body.snapshot, view: history.body.view, commit: mergeCommit.id });
  assert.equal(files.body.comparison, "first-parent");
  assert.deepEqual(files.body.files.map(file => file.path), ["topic file.txt"], "merge files are the exact first-parent committed path list");
  const mainCommit = history.body.commits.find(c => c.subject === "Main change");
  const mainFiles = await call({ action: "files", cwd: repo, snapshot: repoResult.body.snapshot, view: history.body.view, commit: mainCommit.id });
  const rootFile = mainFiles.body.files.find(f => f.path === "root.txt"); assert.ok(rootFile);
  const diff = await call({ action: "diff", cwd: repo, snapshot: repoResult.body.snapshot, file: rootFile.id });
  assert.equal(diff.body.state, "ready"); assert.match(diff.body.patch, /main change/); assert.match(diff.body.patch, /initial/);
  const initialFiles = await call({ action: "files", cwd: repo, snapshot: repoResult.body.snapshot, view: history.body.view, commit: initial });
  assert.equal(initialFiles.body.comparison, "root", JSON.stringify(initialFiles.body));
  const rootDiff = await call({ action: "diff", cwd: repo, snapshot: repoResult.body.snapshot, file: initialFiles.body.files[0].id });
  assert.match(rootDiff.body.patch, /^\+initial$/m);
  const topic = repoResult.body.branches.find(b => b.name === "topic");
  const other = await call({ action: "history", cwd: repo, snapshot: repoResult.body.snapshot, branch: topic.key }); assert.equal(other.body.commits[0].subject, "Topic change");
  assert.equal(await readFile(join(repo, ".git", "HEAD"), "utf8"), beforeHead, "view selection never checks out a branch");
  assert.equal(await readFile(join(repo, "root.txt"), "utf8"), "main change\n", "committed reads leave worktree unchanged");
  for (const action of ["repo", "worktrees"]) {
    const plain = await call({ action, cwd: outside });
    assert.equal(plain.status, 200);
    assert.equal(plain.body.state, "not-repo", `${action}: known directory without Git`);
  }
  await rm(outside, { recursive: true });
  for (const action of ["repo", "worktrees"]) {
    const missing = await call({ action, cwd: outside });
    assert.equal(missing.status, 200);
    assert.equal(missing.body.state, "missing", `${action}: known project after its directory is removed`);
    assert.equal((await call({ action, cwd: join(base, "not-known") })).status, 404, `${action}: unknown project is still an HTTP error`);
  }
  await rm(join(repo, "root.txt")); await mkdir(join(repo, "root.txt"));
  await writeFile(join(repo, "root.txt", "nested.txt"), "directory child\n");
  await writeFile(join(repo, "binary.bin"), Buffer.from([0, 1, 2]));
  await writeFile(join(repo, "large.txt"), "a".repeat(300 * 1024));
  await run(repo, "add", "."); await run(repo, "commit", "-m", "File becomes a directory");
  const transition = (await call({ action: "repo", cwd: repo })).body;
  const request = (action, args) => call({ action, cwd: repo, snapshot: transition.snapshot, ...args });
  const updated = (await request("history", { view: transition.defaultView })).body;
  const changed = (await request("files", { view: updated.view, commit: updated.commits[0].id })).body.files;
  const patchFor = async path => (await request("diff", { file: changed.find(file => file.path === path).id })).body;
  const deletion = await patchFor("root.txt");
  assert.match(deletion.patch, /^-main change$/m); assert.doesNotMatch(deletion.patch, /nested/);
  const addition = await patchFor("root.txt/nested.txt");
  assert.match(addition.patch, /^\+directory child$/m); assert.doesNotMatch(addition.patch, /main change/);
  assert.equal((await patchFor("binary.bin")).state, "binary");
  assert.equal((await patchFor("large.txt")).state, "too-large");
  await run(repo, "checkout", "--detach", initial);
  const detached = (await call({ action: "repo", cwd: repo })).body;
  assert.equal(detached.detached, true); assert.equal(detached.defaultBranch, null);
  const detachedHistory = await call({ action: "history", cwd: repo, snapshot: detached.snapshot, view: detached.defaultView });
  assert.deepEqual(detachedHistory.body.commits.map(c => c.id), [initial]);
  await run(base, "init", "-b", "main"); // Must not fall back to the parent repository.
  await rm(join(repo, ".git"), { recursive: true });
  assert.equal((await call({ action: "history", cwd: repo, snapshot: detached.snapshot, view: detached.defaultView })).status, 400);
});

test("scoped nested chat project resolves consistently for repo, history, diff, and worktrees", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "pi-dashboard-git-nested-")));
  const repo = join(base, "Repository"); const nested = join(repo, "subdir", "chat");
  await mkdir(nested, { recursive: true });
  await run(repo, "init", "-b", "main");
  await run(repo, "config", "user.name", "Fixture"); await run(repo, "config", "user.email", "fixture@example.test");
  await writeFile(join(repo, "file.txt"), "nested project fixture\n");
  await run(repo, "add", "file.txt"); await run(repo, "commit", "-m", "Nested project commit");
  await writeFile(join(repo, "file.txt"), "nested project local change\n");
  const canonicalRepo = await realpath(repo);
  const dashboard = await startDashboard({ project: nested, list: async () => [], presenceDir: join(base, "live"), ownerDir: join(base, "owners"), bookmarkDir: join(base, "bookmarks") });
  t.after(async () => { await dashboard.close(); await rm(base, { recursive: true, force: true }); });
  let scopeIsCurrent = true;
  const scoped = new URL(dashboard.scopedUrl(nested, () => scopeIsCurrent));
  const headers = { Authorization: `Bearer ${scoped.hash.slice(1)}`, Origin: scoped.origin, "Content-Type": "application/json" };
  const request = async (action, more = {}, cwd = nested, withScope = true) => {
    const response = await fetch(scoped.origin + "/api/dashboard/git", { method: "POST", headers,
      body: JSON.stringify({ action, cwd, ...(withScope ? { chatScope: scoped.searchParams.get("chatScope") } : {}), ...more }) });
    return { status: response.status, body: await response.json() };
  };
  const dashboardData = await (await fetch(scoped.origin + "/api/dashboard", { headers })).json();
  assert.deepEqual(dashboardData.projects, [nested], "the nested chat cwd is the only allowlisted project");
  const repoView = await request("repo");
  assert.equal(repoView.body.state, "ready");
  assert.equal(repoView.body.checkout.path, canonicalRepo);
  assert.equal(repoView.body.chatWorktree.path, canonicalRepo);
  assert.equal(repoView.body.chatWorktree.branch, "main");
  const history = await request("history", { snapshot: repoView.body.snapshot, view: repoView.body.defaultView });
  assert.equal(history.body.commits[0].subject, "Nested project commit");
  const files = await request("files", { snapshot: repoView.body.snapshot, view: history.body.view, commit: history.body.commits[0].id });
  const diff = await request("diff", { snapshot: repoView.body.snapshot, file: files.body.files[0].id });
  assert.equal(diff.body.state, "ready"); assert.match(diff.body.patch, /nested project fixture/);
  const worktrees = await request("worktrees");
  assert.equal(worktrees.body.state, "ready");
  assert.equal(worktrees.body.worktrees[0].path, canonicalRepo);
  assert.equal((await request("repo", {}, canonicalRepo)).status, 404, "the repo root is not implicitly allowlisted");
  assert.equal((await request("worktree-status", { worktree: join(base, "absent-worktree") })).status, 400, "nested scope cannot inspect an absent or unregistered checkout");
  const local = await request("worktree-status", { worktree: canonicalRepo });
  assert.equal(local.body.state, "ready", "nested authorized cwd is normalized to the registered repository root");
  const localFile = local.body.files.find(file => file.path === "file.txt");
  assert.ok(localFile);
  const localDiff = await request("worktree-diff", { worktree: canonicalRepo, view: local.body.view, file: localFile.id });
  assert.equal(localDiff.body.state, canReadLive ? "ready" : "metadata-only");
  const localSelection = { worktree: canonicalRepo, view: local.body.view, file: localFile.id };
  assert.deepEqual((await request("worktree-contents", localSelection)).body, canReadLive ? { state: "ready", text: "nested project local change\n" } : { state: "metadata-only" });
  assert.equal((await request("worktree-status", { worktree: canonicalRepo }, nested, false)).status, 400, "nested cwd without scope must not reach the parent repository registry");
  assert.equal((await request("worktree-diff", localSelection, nested, false)).status, 400, "a valid scoped selection cannot be reused without its scope");
  assert.equal((await request("worktree-contents", localSelection, nested, false)).status, 400);
  scopeIsCurrent = false;
  const stale = await request("history", { snapshot: repoView.body.snapshot, view: repoView.body.defaultView });
  assert.equal(stale.status, 410, "a previously valid chat scope cannot continue reading history");
  assert.match(stale.body.error, /Reopen the dashboard from the active chat/);
  assert.equal((await request("worktrees")).status, 410, "a stale scope cannot fall back to project-only worktree access");
  assert.equal((await request("worktree-status", { worktree: canonicalRepo })).status, 410, "stale nested scope cannot request local status");
  assert.equal((await request("worktree-diff", localSelection)).status, 410, "stale nested scope cannot request a previously authorized local patch");
  assert.equal((await request("worktree-contents", localSelection)).status, 410);
  assert.equal((await request("repo", {}, nested, false)).body.state, "not-repo", "unscoped project access does not gain nested-path normalization");
});

test("Dashboard lists linked worktrees and descriptions only for known projects", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "pi-dashboard-worktrees-")));
  const project = join(base, "Main Project");
  const worktree = join(base, "Linked Workspace");
  t.after(() => rm(base, { recursive: true, force: true }));
  await run(base, "init", "-b", "main", project);
  await run(project, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-m", "Initial");
  await run(project, "worktree", "add", "--detach", worktree);
  const description = "Review Dashboard Git changes.";
  const dashboard = await startDashboard({ project, worktreeDescriptions: new Map([[worktree, description]]),
    list: async () => [], presenceDir: join(base, "live"), ownerDir: join(base, "owners"), bookmarkDir: join(base, "bookmarks") });
  t.after(() => dashboard.close());
  const url = new URL(dashboard.url);
  const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: url.origin, "Content-Type": "application/json" };
  const list = cwd => fetch(url.origin + "/api/dashboard/git", { method: "POST", headers, body: JSON.stringify({ action: "worktrees", cwd }) });
  const response = await list(project);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { state: "ready", worktrees: [
    { path: project, primary: true, branch: "main" }, { path: worktree, primary: false, description },
  ] });
  assert.equal((await list(worktree)).status, 404, "an unlisted linked checkout cannot be queried directly");
});

test("registered worktree local changes are selected by category and scoped to the authorized project", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "pi-dashboard-local-")));
  const project = join(base, "Project"); const linked = join(base, "Linked Worktree"); const outsider = join(base, "Other");
  await mkdir(project); await mkdir(outsider);
  await run(project, "init", "-b", "main"); await run(project, "config", "user.name", "Fixture"); await run(project, "config", "user.email", "fixture@example.test");
  await writeFile(join(project, "both.txt"), "base\n");
  await writeFile(join(project, "transition.txt"), "old transition file\n");
  await writeFile(join(project, ".gitattributes"), "filtered.txt filter=sentinel\n");
  await writeFile(join(project, "filtered.txt"), "original\n");
  await run(project, "add", "."); await run(project, "commit", "-m", "base");
  await run(project, "worktree", "add", linked, "-b", "topic");
  const sentinel = join(base, "clean-filter-was-run");
  await run(linked, "config", "filter.sentinel.clean", `sh -c 'echo clean >> ${sentinel}'`);
  await writeFile(join(linked, "filtered.txt"), "changed to trigger status hashing\n");
  const dashboard = await startDashboard({ project, list: async () => [], presenceDir: join(base, "live"), ownerDir: join(base, "owners"), bookmarkDir: join(base, "bookmarks") });
  t.after(async () => { await dashboard.close(); await rm(base, { recursive: true, force: true }); });
  await writeFile(join(linked, "both.txt"), "staged\n"); await run(linked, "add", "both.txt");
  await writeFile(join(linked, "both.txt"), "working\n"); await writeFile(join(linked, "new.txt"), "new file\n");
  await writeFile(join(linked, "nul-containing.txt"), Buffer.from("valid UTF-8 with NUL: \0 byte", "utf8"));
  const url = new URL(dashboard.url); const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: url.origin, "Content-Type": "application/json" };
  const call = async (action, args = {}, cwd = project) => {
    const response = await fetch(url.origin + "/api/dashboard/git", { method: "POST", headers, body: JSON.stringify({ action, cwd, ...args }) });
    return { status: response.status, body: await response.json() };
  };
  const listing = (await call("worktrees")).body.worktrees;
  assert.ok(listing.some(item => item.path === linked));
  assert.equal((await call("worktree-status", { worktree: outsider })).status, 400);
  assert.equal((await call("worktree-status", { worktree: linked }, linked)).status, 404, "linked worktrees are inspected through the authorized project only");
  const status = await call("worktree-status", { worktree: linked });
  assert.equal(status.body.state, "ready");
  await assert.rejects(readFile(sentinel), { code: "ENOENT" }, "status must not invoke repository-defined clean filters");
  await run(linked, "config", "filter.sentinel.process", `sh -c 'echo process >> ${sentinel}; exit 1'`);
  assert.equal((await call("worktree-status", { worktree: linked })).status, 400, "a configured process filter fails closed before status can execute it");
  const listedBoth = status.body.files.find(file => file.path === "both.txt" && file.kind === "staged");
  const listedSelection = { worktree: linked, view: status.body.view, file: listedBoth.id };
  assert.equal((await call("worktree-diff", listedSelection)).status, 400, "patch revalidation also refuses configured process filters");
  assert.equal((await call("worktree-contents", listedSelection)).status, 400, "contents revalidation refuses configured process filters");
  await assert.rejects(readFile(sentinel), { code: "ENOENT" }, "neither status path may run repository-configured process filters");
  await run(linked, "config", "--unset", "filter.sentinel.process");
  assert.deepEqual(status.body.files.filter(file => file.path === "both.txt").map(file => file.kind).sort(), ["staged", "unstaged"]);
  assert.equal(status.body.files.find(file => file.path === "new.txt").kind, "untracked");
  const livePatchState = canReadLive ? "ready" : "metadata-only";
  for (const [path, kind, expected] of [["both.txt", "staged", "staged"], ["both.txt", "unstaged", "working"], ["new.txt", "untracked", "new file"]]) {
    const file = status.body.files.find(item => item.path === path && item.kind === kind);
    assert.equal(file.canRequestContents, true);
    const args = { worktree: linked, view: status.body.view, file: file.id };
    const diff = await call("worktree-diff", args);
    assert.equal(diff.status, 200);
    assert.equal(diff.body.state, kind === "staged" ? "ready" : livePatchState);
    if (diff.body.state === "ready") assert.match(diff.body.patch, new RegExp(`^\\+${expected}$`, "m"));
    const contents = await call("worktree-contents", { ...args, path: "../Other", kind: kind === "staged" ? "unstaged" : "staged" });
    assert.equal(contents.status, 200);
    assert.deepEqual(contents.body, kind === "staged" || canReadLive ? { state: "ready", text: `${expected}\n` } : { state: "metadata-only" });
    assert.equal((await call("worktree-contents", { ...args, file: path })).status, 400, "a literal filename cannot substitute for the file token");
  }
  const nulFile = status.body.files.find(file => file.path === "nul-containing.txt");
  for (const action of ["worktree-diff", "worktree-contents"]) {
    const nulResult = await call(action, { worktree: linked, view: status.body.view, file: nulFile.id });
    assert.deepEqual(nulResult.body, { state: canReadLive ? "binary" : "metadata-only" });
  }
  await assert.rejects(readFile(sentinel), { code: "ENOENT" }, "patch validation status must also suppress repository-configured clean filters");
  await run(linked, "config", "--remove-section", "filter.sentinel");
  await rm(join(linked, "transition.txt")); await mkdir(join(linked, "transition.txt"));
  await writeFile(join(linked, "transition.txt", "child.txt"), "new transition child\n"); await run(linked, "add", "-A", "--", "transition.txt");
  const transitionView = await call("worktree-status", { worktree: linked });
  assert.equal(transitionView.status, 200, JSON.stringify(transitionView.body));
  for (const path of ["transition.txt", "transition.txt/child.txt"]) {
    const file = transitionView.body.files.find(item => item.path === path && item.kind === "staged");
    const transitionPatch = await call("worktree-diff", { worktree: linked, view: transitionView.body.view, file: file.id });
    assert.equal(transitionPatch.body.state, "ready");
    assert.match(transitionPatch.body.patch, new RegExp(path.endsWith("child.txt") ? "new transition child" : "old transition file"));
    assert.doesNotMatch(transitionPatch.body.patch, new RegExp(path.endsWith("child.txt") ? "old transition file" : "new transition child"), "one staged selection must not include its transition sibling");
    const contents = await call("worktree-contents", { worktree: linked, view: transitionView.body.view, file: file.id });
    assert.deepEqual(contents.body, path.endsWith("child.txt") ? { state: "ready", text: "new transition child\n" } : { state: "metadata-only" });
  }
  await run(linked, "reset", "--hard", "HEAD"); await rm(join(linked, "new.txt")); await rm(join(linked, "nul-containing.txt"));
  await rm(join(linked, "both.txt"));
  const deletionView = await call("worktree-status", { worktree: linked });
  const deletion = deletionView.body.files.find(file => file.path === "both.txt" && file.kind === "unstaged");
  const deletionSelection = { worktree: linked, view: deletionView.body.view, file: deletion.id };
  const deletionPatch = await call("worktree-diff", deletionSelection);
  assert.equal(deletionPatch.body.state, "ready"); assert.match(deletionPatch.body.patch, /^-base$/m);
  assert.equal(deletion.canRequestContents, false);
  assert.deepEqual((await call("worktree-contents", deletionSelection)).body, { state: "metadata-only" });
  const oldUnstaged = status.body.files.find(item => item.path === "both.txt" && item.kind === "unstaged");
  assert.deepEqual((await call("worktree-contents", { worktree: linked, view: status.body.view, file: oldUnstaged.id })).body, { state: "metadata-only" }, "a fresh deletion cannot reuse an older modified selection");
  await writeFile(join(linked, "no-final-newline.txt"), "tail");
  const newlineView = await call("worktree-status", { worktree: linked });
  const noNewline = newlineView.body.files.find(file => file.path === "no-final-newline.txt");
  const noNewlinePatch = await call("worktree-diff", { worktree: linked, view: newlineView.body.view, file: noNewline.id });
  assert.equal(noNewlinePatch.body.state, livePatchState);
  if (noNewlinePatch.body.state === "ready") assert.match(noNewlinePatch.body.patch, /\\ No newline at end of file/);
  await rm(join(linked, "no-final-newline.txt")); await writeFile(join(linked, "both.txt"), "base\n");
  const clean = await call("worktree-status", { worktree: linked });
  assert.deepEqual(clean.body.files, []);
  assert.equal((await call("worktree-diff", { worktree: linked, view: status.body.view, file: status.body.files[0].id })).status, 400, "removed changes cannot be read using a stale selection");
});

test("worktree contents are exact, bounded and tied to the selected worktree inode", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "pi-dashboard-contents-")));
  const project = join(base, "Project"); const linkedParent = join(base, "Worktrees");
  const linked = join(linkedParent, "Detached Linked");
  await mkdir(project); await mkdir(linkedParent);
  await run(project, "init", "-b", "main");
  const literalPath = process.platform === "win32" ? "odd [path].txt" : "0:odd [path]\\name.txt";
  await writeFile(join(project, literalPath), "exact base\n");
  await run(project, "add", "--", `:(literal)${literalPath}`);
  await run(project, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "Initial fixture");
  await run(project, "worktree", "add", "--detach", linked);
  const outside = join(base, "outside.txt"); await writeFile(outside, "must never be shown\n");
  const literalText = "<b>indexed literal</b>\t\r\nlast line without newline";
  const limitText = "#\n".repeat(4_000);
  await writeFile(join(linked, literalPath), literalText);
  await writeFile(join(linked, "empty.txt"), "");
  await writeFile(join(linked, "edge-lines.txt"), limitText);
  await writeFile(join(linked, "too-many-lines.txt"), "#\n".repeat(4_001));
  await writeFile(join(linked, "edge-bytes.txt"), "z".repeat(256 * 1024));
  await writeFile(join(linked, "too-many-bytes.txt"), "z".repeat(256 * 1024 + 1));
  await writeFile(join(linked, "invalid.txt"), Buffer.from([0xc3, 0x28]));
  if (process.platform !== "win32") await symlink(outside, join(linked, "indexed-link.txt"));
  await run(linked, "add", "--all");
  await writeFile(join(linked, literalPath), "working on the literal path\n");
  if (process.platform !== "win32") await symlink(outside, join(linked, "working-link.txt"));
  const dashboard = await startDashboard({ project, list: async () => [], presenceDir: join(base, "live"), ownerDir: join(base, "owners"), bookmarkDir: join(base, "bookmarks") });
  t.after(async () => { await dashboard.close(); await rm(base, { recursive: true, force: true }); });
  const url = new URL(dashboard.url); const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: url.origin, "Content-Type": "application/json" };
  const call = async (action, args = {}) => {
    const response = await fetch(url.origin + "/api/dashboard/git", { method: "POST", headers, body: JSON.stringify({ action, cwd: project, worktree: linked, ...args }) });
    return { status: response.status, body: await response.json() };
  };
  const selection = async () => {
    const { status, body } = await call("worktree-status");
    assert.equal(status, 200, JSON.stringify(body));
    return (path, kind = "staged") => {
      const file = body.files.find(file => file.path === path && file.kind === kind);
      assert.ok(file, `${kind}: ${path}`);
      return { view: body.view, file: file.id };
    };
  };
  const select = await selection();
  const contents = async (...args) => {
    const { status, body } = await call("worktree-contents", select(...args));
    assert.equal(status, 200, JSON.stringify(body));
    return body;
  };
  assert.deepEqual(await contents(literalPath), { state: "ready", text: literalText });
  assert.deepEqual(await contents(literalPath, "unstaged"), canReadLive ? { state: "ready", text: "working on the literal path\n" } : { state: "metadata-only" });
  if (canReadLive) {
    const { body } = await call("worktree-diff", select(literalPath, "unstaged"));
    assert.equal(body.state, "ready");
    assert.match(body.patch, /^-<b>indexed literal<\/b>/m);
    assert.match(body.patch, /^\+working on the literal path$/m);
  }
  assert.deepEqual(await contents("empty.txt"), { state: "ready", text: "" });
  assert.deepEqual(await contents("edge-lines.txt"), { state: "ready", text: limitText });
  assert.deepEqual((await call("worktree-diff", select("edge-lines.txt"))).body, { state: "too-large" }, "patch overhead must not hide eligible complete text");
  const edgeBytes = await contents("edge-bytes.txt");
  assert.equal(edgeBytes.state, "ready"); assert.equal(edgeBytes.text.length, 256 * 1024);
  assert.deepEqual(await contents("invalid.txt"), { state: "binary" });
  for (const name of ["too-many-lines.txt", "too-many-bytes.txt"]) assert.deepEqual(await contents(name), { state: "too-large" });
  if (process.platform !== "win32") {
    assert.deepEqual(await contents("indexed-link.txt"), { state: "metadata-only" });
    assert.deepEqual(await contents("working-link.txt", "untracked"), { state: "metadata-only" });
  }
  await rm(join(linked, literalPath));
  assert.deepEqual(await contents(literalPath), { state: "ready", text: literalText }, "staged content does not depend on a live file");
  assert.deepEqual(await contents(literalPath, "unstaged"), { state: "metadata-only" });
  const oldGitFile = await readFile(join(linked, ".git"));
  const moved = join(base, "Moved Linked");
  await rename(linked, moved);
  await mkdir(linked);
  // Keep the administrative directory/registry intact; only replace the worktree inode.
  await writeFile(join(linked, ".git"), oldGitFile);
  await writeFile(join(linked, literalPath), "replacement checkout text\n");
  const stale = await call("worktree-contents", select(literalPath, "unstaged"));
  assert.equal(stale.status, 400);
  assert.match(stale.body.error, /selection expired/);

  if (process.platform !== "win32") {
    await rm(linked, { recursive: true });
    await rename(moved, linked);
    for (const [entry, destination, redirectedRoot] of [
      [linked, moved, moved],
      [linkedParent, join(base, "Moved Parent"), join(base, "Moved Parent", "Detached Linked")],
    ]) {
      await rename(entry, destination);
      await symlink(destination, entry, "dir");
      assert.equal(await realpath(linked), redirectedRoot);
      const listing = await call("worktrees");
      assert.ok(listing.body.worktrees.some(item => item.path === linked), "Git still lists the original registered pathname");
      const token = select(literalPath);
      for (const action of ["worktree-status", "worktree-diff", "worktree-contents"]) {
        const result = await call(action, action === "worktree-status" ? {} : token);
        assert.equal(result.status, 400, `${entry}: ${action} must not authorize the redirected path`);
        assert.match(result.body.error, /registered worktree is unavailable or has changed/);
        assert.equal(Object.keys(result.body).join(","), "error", "no metadata or text from the redirected checkout is returned");
      }
      await rm(entry); await rename(destination, entry);
    }
    const restored = await selection();
    assert.deepEqual((await call("worktree-contents", restored(literalPath))).body, { state: "ready", text: literalText }, "a canonical registered checkout still works");
  }
});

test("Darwin helper rejects a parent redirect or moved root before reading a descriptor", { skip: !hasDarwinReader }, async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "pi-dashboard-native-race-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const raceReader = join(base, "race-reader");
  const raceSource = fileURLToPath(new URL("./fixtures/dashboard-git-read-darwin-race.c", import.meta.url));
  const compile = spawnSync("/usr/bin/xcrun", ["--sdk", "macosx", "clang", "-std=c11", "-Wall", "-Wextra", "-Werror", raceSource, "-o", raceReader], { encoding: "utf8", timeout: 30_000 });
  assert.equal(compile.status, 0, compile.error?.message ?? compile.stderr);
  const fixture = async (name) => {
    const root = join(base, name); const nested = join(root, "nested");
    await mkdir(nested, { recursive: true });
    await writeFile(join(nested, "target.txt"), name);
    const identity = await stat(root, { bigint: true });
    return { root, nested, args: [root, "nested/target.txt", String(identity.dev), String(identity.ino)] };
  };
  const call = (bin, args, env = {}) => spawnSync(bin, args, { encoding: "utf8", timeout: 5000, cwd: "/", env });
  const inside = await fixture("inside"); const outside = await fixture("outside");
  const normal = call(fileURLToPath(darwinReader), inside.args);
  assert.equal(normal.status, 0, normal.error?.message ?? normal.stderr);
  assert.equal(normal.stdout, "inside");
  // A replacement directory must not be accepted even if it looks ordinary.
  const wrongIdentity = call(fileURLToPath(darwinReader), [outside.root, ...inside.args.slice(1)]);
  assert.equal(wrongIdentity.status, 2); assert.equal(wrongIdentity.stdout, "");
  for (const [name, when, moveRoot] of [["before-parent", "before", false], ["after-parent", "after", false], ["after-root", "after", true]]) {
    const item = await fixture(name);
    const result = call(raceReader, item.args, {
      PI_TEST_WHEN: when, PI_TEST_FROM: moveRoot ? item.root : item.nested,
      PI_TEST_MOVED: join(base, `${name}-moved`), PI_TEST_REDIRECT: moveRoot ? outside.root : outside.nested,
    });
    assert.equal(result.status, 2, `${name}: read called (91), fixture swap failed (90), or unexpected helper error: ${result.error ?? result.stderr}`);
    assert.equal(result.stdout, "", `${name}: no outside or moved-file bytes may be published`);
    assert.equal(await realpath(moveRoot ? item.root : item.nested), moveRoot ? outside.root : outside.nested, "the test exercised the intended directory swap");
  }
});

test("Dashboard Git graph does not fetch a missing blob in a partial clone", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "pi-dashboard-git-offline-"));
  const origin = join(base, "source"); const project = join(base, "Partial Clone");
  t.after(() => rm(base, { recursive: true, force: true }));
  await run(base, "init", "-b", "main", origin);
  await run(origin, "config", "user.name", "Fixture Author"); await run(origin, "config", "user.email", "fixture@example.test");
  await run(origin, "config", "uploadpack.allowFilter", "true");
  await writeFile(join(origin, "file.txt"), "promised content\n");
  await run(origin, "add", "."); await run(origin, "commit", "-m", "Promised blob");
  await run(base, "clone", "--no-checkout", "--no-local", "--filter=blob:none", origin, project);
  await run(project, "config", "protocol.file.allow", "always");
  const packDir = join(project, ".git", "objects", "pack");
  const before = (await readdir(packDir)).sort();
  assert.ok(before.some(file => file.endsWith(".promisor")));
  const dashboard = await startDashboard({ project, list: async () => [], presenceDir: join(base, "live"), ownerDir: join(base, "owners"), bookmarkDir: join(base, "bookmarks") });
  t.after(() => dashboard.close());
  const url = new URL(dashboard.url);
  const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: url.origin, "Content-Type": "application/json" };
  const call = (action, args) => fetch(url.origin + "/api/dashboard/git", { method: "POST", headers, body: JSON.stringify({ action, cwd: project, ...args }) });
  const { snapshot, defaultView } = await (await call("repo")).json();
  const { commits, view } = await (await call("history", { snapshot, view: defaultView })).json();
  const { files } = await (await call("files", { snapshot, view, commit: commits[0].id })).json();
  assert.equal(files[0].path, "file.txt");
  assert.equal((await call("diff", { snapshot, file: files[0].id })).status, 400);
  assert.deepEqual((await readdir(packDir)).sort(), before);
});

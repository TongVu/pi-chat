import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, writeFile, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { startDashboard } from "../src/dashboard.ts";

async function run(cwd, ...args) {
  return new Promise((resolve, reject) => {
    const p = spawn("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
    let stdout = "", stderr = "";
    p.stdout.on("data", chunk => stdout += chunk); p.stderr.on("data", chunk => stderr += chunk);
    p.once("error", reject); p.once("close", (code) => code === 0 ? resolve(stdout.trim()) : reject(new Error(`git ${args.join(" ")} failed: ${stderr}`)));
  });
}
test("Dashboard Git graph reads committed topology and diffs without changing the worktree or checkout", async (t) => {
  const base = await mkdtemp(join(tmpdir(), "pi-dashboard-git-")); const repo = join(base, "Project 42 With Spaces"); const outside = join(base, "outside");
  await mkdir(repo); await mkdir(outside);
  const dashboard = await startDashboard({ list: async () => [{ id: "s", cwd: repo, path: "", name: "Repo" }, { id: "n", cwd: outside, path: "", name: "Non-repository" }], presenceDir: join(base, "live"), ownerDir: join(base, "owners"), bookmarkDir: join(base, "bookmarks") });
  t.after(async () => { dashboard.close(); await rm(base, { recursive: true, force: true }); });
  await run(repo, "init", "-b", "main"); await run(repo, "config", "user.name", "Fixture Author"); await run(repo, "config", "user.email", "fixture@example.test");
  await writeFile(join(repo, "root.txt"), "initial\n"); await run(repo, "add", "root.txt"); await run(repo, "commit", "-m", "Initial commit");
  const initial = await run(repo, "rev-parse", "HEAD");
  await run(repo, "branch", "topic"); await writeFile(join(repo, "root.txt"), "main change\n"); await run(repo, "commit", "-am", "Main change");
  await run(repo, "checkout", "topic"); await writeFile(join(repo, "topic file.txt"), "topic\n"); await run(repo, "add", "topic file.txt"); await run(repo, "commit", "-m", "Topic change");
  await run(repo, "checkout", "main"); await run(repo, "merge", "--no-ff", "topic", "-m", "Merge topic");
  await run(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  const beforeHead = await readFile(join(repo, ".git", "HEAD"), "utf8");
  const url = new URL(dashboard.url); const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: url.origin, "Content-Type": "application/json" };
  const call = async (body) => { const r = await fetch(url.origin + "/api/dashboard/git", { method: "POST", headers, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
  const repoResult = await call({ action: "repo", cwd: repo }); assert.equal(repoResult.status, 200); assert.equal(repoResult.body.state, "ready");
  assert.ok(repoResult.body.branches.some(b => b.kind === "remote" && b.name === "origin/main"));
  assert.equal(repoResult.body.branches.find(b => b.name === "main").current, true);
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
  assert.equal((await call({ action: "repo", cwd: outside })).body.state, "not-repo", "a Dashboard-known directory without Git is distinct from an unknown project");
  assert.equal((await call({ action: "repo", cwd: join(base, "not-known") })).status, 404);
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

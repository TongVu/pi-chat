import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { startDashboard } from "../src/dashboard.ts";

const base = await realpath(await mkdtemp(join(tmpdir(), "pi-dashboard-git-preview-")));
const project = join(base, "Disposable Project");
const plain = join(base, "Plain Project (No Git)");
await mkdir(project);
await mkdir(plain);
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
Object.assign(gitEnv, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" });
const git = (...args) => new Promise((resolve, reject) => {
  const child = spawn("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd: project, env: gitEnv, stdio: "ignore" });
  child.once("error", reject);
  child.once("close", code => code === 0 ? resolve() : reject(new Error(`git ${args.join(" ")} exited ${code}`)));
});
await git("init", "-b", "main");
await git("config", "user.name", "Dashboard Preview");
await git("config", "user.email", "preview@example.test");
await writeFile(join(project, `${"long-path-segment-".repeat(8)}fixture.txt`), `${"wide-diff-line-".repeat(24)}\n`);
await writeFile(join(project, "local-changes.txt"), "base content\n");
await git("add", "."); await git("commit", "-m", "Initial preview commit");
const longBranch = `feature/${"TICKET-42-very-long-unbroken-reference-".repeat(3)}preview`;
await git("branch", longBranch);
await writeFile(join(project, "remote-tip-only.txt"), `${"remote-tracking-only-change-".repeat(20)}\n`);
await git("add", "."); await git("commit", "-m", "Remote tracking ref has a distinct tip");
await git("update-ref", `refs/remotes/origin/${longBranch}`, "HEAD");
for (let i = 1; i <= 16; i++) {
  const name = `preview/scroll-${String(i).padStart(2, "0")}`;
  await git("branch", name);
  await git("update-ref", `refs/remotes/origin/${name}`, "HEAD");
}
const linked = join(base, `Scoped Chat ${"LongProjectDirectorySegment".repeat(4)}`);
await git("worktree", "add", linked, longBranch);
const gitAt = (...args) => new Promise((resolve, reject) => {
  const child = spawn("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-C", linked, ...args], { env: gitEnv, stdio: "ignore" });
  child.once("error", reject);
  child.once("close", code => code === 0 ? resolve() : reject(new Error(`git ${args.join(" ")} exited ${code}`)));
});
await writeFile(join(linked, "local-changes.txt"), "staged version\n");
await gitAt("add", "local-changes.txt");
await writeFile(join(linked, "local-changes.txt"), "working-tree version\n");
await writeFile(join(linked, "untracked-preview.txt"), "new untracked fixture\n");
await git("config", "--local", `pi-chat-worktree.${linked}.name`, "Chat Explorer Enhancement");
await git("config", "--local", `pi-chat-worktree.${linked}.description`, "Related chats explorer and fresh-chat handoff");
const clean = join(base, "Clean Worktree");
await git("worktree", "add", "-b", "preview/cleanup-example", clean);
await git("config", "--local", "branch.preview/cleanup-example.description", "Example eligible for copying a removal command");
const dashboard = await startDashboard({
  project,
  list: async () => [
    { id: "preview-long-project", cwd: linked, path: join(linked, "preview-session.jsonl"), name: "Long-named linked worktree", firstMessage: "Header wrapping and copy preview", modified: new Date() },
    { id: "preview-plain-project", cwd: plain, path: join(plain, "preview-session.jsonl"), name: "Plain project without Git", firstMessage: "Project Git unavailable-state preview", modified: new Date() },
  ],
  presenceDir: join(base, "live"), ownerDir: join(base, "owners"), bookmarkDir: join(base, "bookmarks"),
});
const scopedUrl = dashboard.scopedUrl(linked, () => true);
if (process.argv.includes("--verify-api")) {
  try {
    const url = new URL(scopedUrl);
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: url.origin, "Content-Type": "application/json" };
    const gitApi = async (action, args = {}) => {
      const response = await fetch(`${url.origin}/api/dashboard/git`, { method: "POST", headers, body: JSON.stringify({
        cwd: project, chatScope: url.searchParams.get("chatScope"), action, ...args,
      }) });
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      return body;
    };
    const listing = await gitApi("worktrees");
    assert.ok(listing.worktrees.some(item => item.path === linked && item.taskName === "Chat Explorer Enhancement"));
    assert.ok(listing.worktrees.some(item => item.path === clean && item.description?.includes("copying a removal command")));
    const status = await gitApi("worktree-status", { worktree: linked });
    for (const [path, kind, expected] of [["local-changes.txt", "staged", "staged version"], ["local-changes.txt", "unstaged", "working-tree version"], ["untracked-preview.txt", "untracked", "new untracked fixture"]]) {
      const entry = status.files.find(file => file.path === path && file.kind === kind);
      assert.ok(entry?.canRequestContents, `${kind}: ${path}`);
      const tokens = { worktree: linked, view: status.view, file: entry.id };
      const patch = await gitApi("worktree-diff", tokens);
      const contents = await gitApi("worktree-contents", tokens);
      assert.equal(patch.state, "ready", `${kind} patch: ${JSON.stringify(patch)}`);
      assert.ok(patch.patch.split("\n").includes(`+${expected}`));
      assert.deepEqual(contents, { state: "ready", text: `${expected}\n` });
      console.log(`Verified scoped fixture API: ${JSON.stringify({ kind, path, patch, contents })}`);
    }
  } catch (error) {
    await dashboard.close();
    await rm(base, { recursive: true, force: true });
    throw error;
  }
}
console.log(`Disposable Project Git preview: ${dashboard.url}`);
console.log(`Scoped linked-chat worktree preview: ${scopedUrl}`);
console.log("In the project-only preview, search for Chat Explorer Enhancement to see a labeled dirty worktree, or cleanup-example to see Copy removal command for a clean worktree. No removal is executed by the page.");
console.log('Safari unavailable-state check (use the first, unscoped URL): Select "Plain Project (No Git)", then open Project Git using the Git button beside the project heading. Check for the path, "This project is not a Git repository.", and Close, with no Graph/Worktrees switch, search, or selection prompt. Close the dialog by keyboard, select "Disposable Project" on the same page, open Project Git, then activate Worktrees. Verify the search and registered checkouts are usable and a search for "no-such-worktree" reports no matches.');
console.log("The main checkout is clean. The linked worktree contains local-changes.txt in both Staged and Unstaged plus untracked-preview.txt. In Project Git > Worktrees, search TICKET-42, select the linked checkout, and inspect each distinct patch and File contents view; the primary checkout remains clean. Linux and macOS with the trusted native reader can show bounded live text (on macOS, build it with npm run build:git-reader). The short Disposable Project and long-named linked worktree are both selectable. Compare headers at one fixed width, then narrow across 860px and 700px; verify toolbar alignment, wrapping, and keyboard access. In Graph, search TICKET-42 and switch between Local and Remote-tracking without retyping; click or press Enter for the unique match to compare distinct histories. Press Ctrl-C to stop and remove the fixture.");
let closing = false;
async function stop() {
  if (closing) return; closing = true;
  dashboard.close(); await rm(base, { recursive: true, force: true }); process.exit(0);
}
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());

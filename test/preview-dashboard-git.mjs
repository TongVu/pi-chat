import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { startDashboard } from "../src/dashboard.ts";

const base = await mkdtemp(join(tmpdir(), "pi-dashboard-git-preview-"));
const project = join(base, "Disposable Project");
const plain = join(base, "Plain Project (No Git)");
await mkdir(project);
await mkdir(plain);
const git = (...args) => new Promise((resolve, reject) => {
  const child = spawn("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd: project, stdio: "ignore" });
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
  const child = spawn("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-C", linked, ...args], { stdio: "ignore" });
  child.once("error", reject);
  child.once("close", code => code === 0 ? resolve() : reject(new Error(`git ${args.join(" ")} exited ${code}`)));
});
await writeFile(join(linked, "local-changes.txt"), "staged version\n");
await gitAt("add", "local-changes.txt");
await writeFile(join(linked, "local-changes.txt"), "working-tree version\n");
await writeFile(join(linked, "untracked-preview.txt"), "new untracked fixture\n");
const dashboard = await startDashboard({
  project,
  list: async () => [
    { id: "preview-long-project", cwd: linked, path: join(linked, "preview-session.jsonl"), name: "Long-named linked worktree", firstMessage: "Header wrapping and copy preview", modified: new Date() },
    { id: "preview-plain-project", cwd: plain, path: join(plain, "preview-session.jsonl"), name: "Plain project without Git", firstMessage: "Project Git unavailable-state preview", modified: new Date() },
  ],
  presenceDir: join(base, "live"), ownerDir: join(base, "owners"), bookmarkDir: join(base, "bookmarks"),
});
console.log(`Disposable Project Git preview: ${dashboard.url}`);
console.log(`Scoped linked-chat worktree preview: ${dashboard.scopedUrl(linked, () => true)}`);
console.log('Safari unavailable-state check (use the first, unscoped URL): Select "Plain Project (No Git)", then open Project Git using the Git button beside the project heading. Check for the path, "This project is not a Git repository.", and Close, with no Graph/Worktrees switch, search, or selection prompt. Close the dialog by keyboard, select "Disposable Project" on the same page, open Project Git, then activate Worktrees. Verify the search and registered checkouts are usable and a search for "no-such-worktree" reports no matches.');
console.log("The main checkout is clean. The linked worktree contains local-changes.txt in both Staged and Unstaged plus untracked-preview.txt. In Project Git > Worktrees, search TICKET-42, select the linked checkout, and inspect each distinct patch; the primary checkout remains clean. Linux can show bounded live-file patches; on other platforms, unstaged/untracked content is intentionally metadata-only (staged Git-object patches remain available). The short Disposable Project and long-named linked worktree are both selectable. Compare headers at one fixed width, then narrow across 860px and 700px; verify toolbar alignment, wrapping, and keyboard access. In Graph, search TICKET-42 and switch between Local and Remote-tracking without retyping; click or press Enter for the unique match to compare distinct histories. Press Ctrl-C to stop and remove the fixture.");
let closing = false;
async function stop() {
  if (closing) return; closing = true;
  dashboard.close(); await rm(base, { recursive: true, force: true }); process.exit(0);
}
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());

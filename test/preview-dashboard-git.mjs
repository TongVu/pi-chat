import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { startDashboard } from "../src/dashboard.ts";

const base = await mkdtemp(join(tmpdir(), "pi-dashboard-git-preview-"));
const project = join(base, "Disposable Project");
await mkdir(project);
const git = (...args) => new Promise((resolve, reject) => {
  const child = spawn("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], { cwd: project, stdio: "ignore" });
  child.once("error", reject);
  child.once("close", code => code === 0 ? resolve() : reject(new Error(`git ${args.join(" ")} exited ${code}`)));
});
await git("init", "-b", "main");
await git("config", "user.name", "Dashboard Preview");
await git("config", "user.email", "preview@example.test");
await writeFile(join(project, `${"long-path-segment-".repeat(8)}fixture.txt`), `${"wide-diff-line-".repeat(24)}\n`);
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
const dashboard = await startDashboard({
  project,
  list: async () => [{ id: "preview-long-project", cwd: linked, path: join(linked, "preview-session.jsonl"), name: "Long-named linked worktree", firstMessage: "Header wrapping and copy preview", modified: new Date() }],
  presenceDir: join(base, "live"), ownerDir: join(base, "owners"), bookmarkDir: join(base, "bookmarks"),
});
console.log(`Disposable Project Git preview: ${dashboard.url}`);
console.log(`Scoped linked-chat worktree preview: ${dashboard.scopedUrl(linked, () => true)}`);
console.log("The short Disposable Project and long-named linked worktree are both selectable in this dashboard. Compare their headers at one fixed width, then narrow across 860px and 700px; verify toolbar right alignment, wrapping, and keyboard access. In Project Git, scroll either branch list to check that search and tabs stay fixed. Search TICKET-42 and switch between Local and Remote-tracking without retyping; click or press Enter for the unique match to compare distinct histories. Press Ctrl-C to stop and remove the fixture.");
let closing = false;
async function stop() {
  if (closing) return; closing = true;
  dashboard.close(); await rm(base, { recursive: true, force: true }); process.exit(0);
}
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());

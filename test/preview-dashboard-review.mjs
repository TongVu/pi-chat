import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startDashboard } from "../src/dashboard.ts";

/** Start the persistent, loopback-only synthetic Review changes preview. No provider or real launcher is used. */
export async function startDashboardReviewPreview({ waitForReviewerDrain = async () => {} } = {}) {
  const scratch = await mkdtemp(join(tmpdir(), "pi-review-preview-"));
  let dashboard;
  let closing;
  const close = () => closing ??= Promise.resolve().then(async () => {
    try { await dashboard?.close(); }
    finally { await rm(scratch, { recursive: true, force: true }); }
  });
  try {
    const base = await realpath(scratch);
    const root = join(base, "synthetic-worktree"), host = join(base, "synthetic-dashboard-host");
    const hooks = join(base, "empty-hooks");
    await mkdir(hooks);
    const env = { PATH: "/usr/bin:/bin", HOME: base, TMPDIR: base, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
    async function repository(cwd, marker) {
      await mkdir(cwd);
      const git = (...args) => execFileSync("/usr/bin/git", ["-c", `core.hooksPath=${hooks}`, "-c", "commit.gpgsign=false", ...args], { cwd, env, stdio: ["ignore", "pipe", "ignore"] });
      git("init", "-b", "fixture");
      git("config", "user.name", "Synthetic Review Preview");
      git("config", "user.email", "preview@example.invalid");
      await writeFile(join(cwd, "marker.txt"), "synthetic marker baseline\n");
      git("add", "marker.txt"); git("commit", "-m", "synthetic preview base");
      await writeFile(join(cwd, "marker.txt"), `${marker}\n`);
    }
    await repository(host, "synthetic host-only marker");
    await repository(root, "synthetic review marker");
    const session = { id: "synthetic-preview-session", cwd: root, path: "/unrelated/transcript.jsonl", name: "Synthetic Review Preview", modified: new Date() };
    const quickCalls = [], roles = [], aborts = [], drains = [];
    let quotaReads = 0;
    dashboard = await startDashboard({
      project: host,
      readQuota: async () => { quotaReads++; return undefined; },
      list: async () => [session],
      presenceDir: join(scratch, "live"), ownerDir: join(scratch, "owners"), bookmarkDir: join(scratch, "bookmarks"),
      verifyChat: async (...args) => { quickCalls.push(args); },
      teamReview: async input => {
        roles.push(input);
        if (input.packet.intent === "keep pending") {
          await new Promise(resolve => {
            if (input.signal.aborted) resolve();
            else input.signal.addEventListener("abort", resolve, { once: true });
          });
          aborts.push(input.role);
          await waitForReviewerDrain();
          drains.push(input.role);
          return { report: "late synthetic result" };
        }
        if (input.role === "testLead") throw new Error("synthetic role failure");
        if (input.role !== "main") return { report: "synthetic evidence" };
        return { report: JSON.stringify({
          whatChanged: "Adds the synthetic marker.", whatChangedEvidence: "synthetic review marker", whatChangedEvidencePath: "marker.txt",
          readingOrder: ["marker.txt"], findings: [{ title: "Fixture behavior", path: "marker.txt", trigger: "The marker is present.", consequence: "The fixture demonstrates one report.", evidence: "synthetic review marker" }],
          unreviewedAreas: [], remainingChecks: ["Run real checks separately; no tests ran in this preview."],
        }) };
      },
    });
    return { dashboard, root, host, scratch, quickCalls, roles, aborts, drains, get quotaReads() { return quotaReads; }, close };
  } catch (error) {
    await close();
    throw error;
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  for (const key of Object.keys(process.env)) if (/^GIT_/i.test(key)) delete process.env[key];
  Object.assign(process.env, { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "" });
  const preview = await startDashboardReviewPreview();
  console.log(`Synthetic Review changes preview: ${preview.dashboard.url}`);
  console.log("Open this loopback URL in a browser. No provider, live checkout, live quota, or terminal is used. Press Ctrl+C to close and remove the fixture.");
  let stopping;
  const close = () => stopping ??= preview.close().catch(error => {
    console.error(error);
    process.exitCode = 1;
  }).finally(() => {
    process.off("SIGINT", close);
    process.off("SIGTERM", close);
  });
  process.on("SIGINT", close);
  process.on("SIGTERM", close);
}

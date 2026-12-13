import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Test-only Darwin prerequisite. The only resolution change is the exact
 * dashboard-git.ts URL, redirected to an unchanged copy with the real native
 * reader at its fixed sibling path. Production has no override or fallback.
 * Call before importing dashboard/review modules and close after all work drains.
 * Each exact-selection test file runs in its own Node test process.
 */
export async function loadDashboardReviewFixture() {
  let scratch;
  let hook;
  let closing;
  const close = () => closing ??= Promise.resolve().then(async () => {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  });
  try {
    if (process.platform === "darwin") {
      scratch = await realpath(await mkdtemp(join(tmpdir(), "pi-review-native-fixture-")));
      await mkdir(join(scratch, "native"), { mode: 0o700 });
      const original = pathToFileURL(await realpath(new URL("../src/dashboard-git.ts", import.meta.url)));
      const copy = join(scratch, "dashboard-git.ts");
      await copyFile(original, copy);
      // Absolute trusted toolchain entrypoint; only a narrow system PATH for
      // xcrun/clang's system children, never an inherited/candidate PATH.
      execFileSync("/usr/bin/xcrun", [
        "--sdk", "macosx", "clang", "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2",
        fileURLToPath(new URL("../src/native/dashboard-git-read-darwin.c", import.meta.url)),
        "-o", join(scratch, "native", "dashboard-git-read-darwin"),
      ], {
        cwd: scratch,
        env: { PATH: "/usr/bin:/bin", ...(process.env.HOME ? { HOME: process.env.HOME } : {}), ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}) },
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 30_000,
      });
      const redirected = pathToFileURL(copy).href;
      hook = registerHooks({
        resolve(specifier, context, nextResolve) {
          const resolved = nextResolve(specifier, context);
          return resolved.url === original.href ? { ...resolved, url: redirected } : resolved;
        },
      });
    }
    // No static imports of these entrypoints before the exact-URL hook.
    const { createDashboardReview, dashboardMainReportMaxBytes } = await import("../src/dashboard-review.ts");
    const { startDashboard } = await import("../src/dashboard.ts");
    return { createDashboardReview, dashboardMainReportMaxBytes, startDashboard, nativeScratch: scratch, close };
  } catch (error) {
    await close();
    throw new Error("Synthetic dashboard review prerequisite/import failed; genuine untracked capture is required.", { cause: error });
  } finally {
    hook?.deregister();
  }
}

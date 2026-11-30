import { spawnSync } from "node:child_process";
import { mkdtempSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "darwin") {
  console.log("The native Dashboard Git reader is only needed on macOS.");
} else {
  // Build next to the trusted extension source, never inside a checkout chosen
  // for inspection. Publish atomically only after the compiler succeeds.
  const dir = mkdtempSync(fileURLToPath(new URL("./.build-", import.meta.url)));
  try {
    const target = join(dir, "reader");
    const source = fileURLToPath(new URL("./dashboard-git-read-darwin.c", import.meta.url));
    const result = spawnSync("/usr/bin/xcrun", ["--sdk", "macosx", "clang", "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2", source, "-o", target], { stdio: "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error("Could not build the native Dashboard Git reader; install current Xcode Command Line Tools.");
    renameSync(target, fileURLToPath(new URL("./dashboard-git-read-darwin", import.meta.url)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

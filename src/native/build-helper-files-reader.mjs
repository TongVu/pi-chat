import { spawnSync } from "node:child_process";
import { mkdtempSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const platform = process.platform;
if (!['darwin', 'linux'].includes(platform)) {
  console.log("The rooted helper file reader is supported only on macOS and Linux.");
} else {
  const dir = mkdtempSync(fileURLToPath(new URL("./.helper-build-", import.meta.url)));
  try {
    const target = join(dir, "reader");
    const source = fileURLToPath(new URL("./helper-files.c", import.meta.url));
    const compiler = platform === "darwin" ? "/usr/bin/xcrun" : "/usr/bin/cc";
    const args = platform === "darwin"
      ? ["--sdk", "macosx", "clang", "-std=c11", "-Wall", "-Wextra", "-Werror", "-O2", source, "-o", target]
      : ["-std=c11", "-Wall", "-Wextra", "-Werror", "-O2", source, "-o", target];
    const result = spawnSync(compiler, args, { stdio: "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error("Could not build the rooted helper file reader.");
    const output = fileURLToPath(new URL(`./helper-files-reader-${platform}`, import.meta.url));
    renameSync(target, output);
    console.log(`Built trusted helper reader at ${output}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

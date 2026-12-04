import { execFile } from "node:child_process";
import { lstat, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

export const codingSandboxSupported = process.platform === "linux";
const bubblewrap = "/usr/bin/bwrap";
const git = "/usr/bin/git";
const snapshotScript = fileURLToPath(new URL("./coding-snapshot.py", import.meta.url));
const sha = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const shellTimeout = 35_000;
const shellOutput = 32 * 1024;
const patchLimit = 96 * 1024;
const gitEnv = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" };

type Execution = { exitCode: number | null; stdout: string; stderr: string; error?: string };
function execute(file: string, args: string[], signal: AbortSignal, timeout: number, maxBuffer: number, env = {}): Promise<Execution> {
  if (signal.aborted) return Promise.resolve({ exitCode: null, stdout: "", stderr: "", error: "Cancelled" });
  return new Promise((resolve) => {
    let outcome: Execution | undefined, closed = false;
    const finish = () => { if (closed && outcome) resolve(outcome); };
    const failure = (error: string) => ({ exitCode: null, stdout: "", stderr: "", error });
    const child = execFile(file, args, { cwd: "/", env, signal, timeout, maxBuffer, killSignal: "SIGKILL", encoding: "utf8" }, (error, stdout, stderr) => {
      outcome = signal.aborted ? failure("Cancelled")
        : error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? failure("Output exceeded the size limit; narrow the command.")
        : error?.killed ? failure("Command timed out.")
        : typeof error?.code === "string" ? failure("Sandbox tool is unavailable.")
        : { exitCode: error ? (error.code ?? null) : 0, stdout, stderr };
      finish();
    });
    child.once("close", () => { closed = true; finish(); });
  });
}

// No dynamic host PATH, credentials, project environment, user tools, display, or network.
// Preparation gets two additional read-only mounts. They are never present for worker commands.
function sandboxArgs(workspace: string) {
  return ["--unshare-user", "--disable-userns", "--unshare-pid", "--unshare-net", "--unshare-ipc", "--unshare-uts",
    "--hostname", "pi-coding-worker", "--die-with-parent", "--new-session", "--cap-drop", "ALL", "--clearenv",
    ...["bin", "lib", "lib64", "share"].flatMap(dir => ["--ro-bind-try", `/usr/${dir}`, `/usr/${dir}`]),
    "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
    "--proc", "/proc", "--dev", "/dev", "--size", String(64 * 1024 * 1024), "--tmpfs", "/tmp", "--dir", "/tmp/home",
    "--bind", workspace, "/workspace", "--chdir", "/workspace", "--setenv", "PATH", "/usr/bin:/bin", "--setenv", "HOME", "/tmp/home",
    "--setenv", "LANG", "C.UTF-8", ...Object.entries(gitEnv).flatMap(([key, value]) => ["--setenv", key, value])];
}

export type CodingWorkspace = {
  head: string; omitted: number;
  shell(command: string): Promise<Execution>;
  patch(): Promise<{ patch?: string; patchIssue?: string }>;
  close(): Promise<void>;
};

export async function prepareCodingWorkspace(cwd: string, signal: AbortSignal): Promise<CodingWorkspace> {
  if (!codingSandboxSupported) throw new Error("The coding worker requires Linux and /usr/bin/bwrap. No unsandboxed fallback.");
  const root = await realpath(cwd);
  // Fixed, read-only metadata queries only. All worktree content and Git index processing happen inside the prep sandbox.
  const meta = await execute(git, ["--no-pager", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-C", root, "rev-parse", "--path-format=absolute",
    "--show-toplevel", "--absolute-git-dir", "--git-common-dir"], signal, 4_000, 12_288, gitEnv);
  const [top, gitDir, commonDir, extra] = meta.stdout.trimEnd().split("\n");
  if (meta.exitCode !== 0 || top !== root || !gitDir || !commonDir || extra !== undefined ||
      root === "/" || commonDir === "/" || !commonDir.startsWith("/") || await realpath(commonDir) !== commonDir ||
      await realpath(gitDir) !== gitDir || !(await lstat(commonDir)).isDirectory()) {
    throw new Error("Open the chat at a Git checkout root before starting the coding worker.");
  }
  const gitLocation = relative(commonDir, gitDir);
  const linked = async () => {
    if (!/^worktrees\/[^/]+$/.test(gitLocation)) return false;
    const backlink = join(gitDir, "gitdir"), info = await lstat(backlink);
    return info.isFile() && info.size < 4096 && (await readFile(backlink, "utf8")).trim() === join(root, ".git");
  };
  if (gitLocation ? !await linked() : commonDir !== join(root, ".git")) {
    throw new Error("The coding worker requires a standard Git checkout or registered linked worktree.");
  }
  signal.throwIfAborted();
  const workspace = await mkdtemp("/tmp/pi-chat-coding-");
  const pending = new Set<Promise<Execution>>();
  let closed = false;
  const close = async () => {
    closed = true;
    await Promise.allSettled(pending);
    await rm(workspace, { recursive: true, force: true });
  };
  try {
    const mount = sandboxArgs(workspace);
    const run = (args: string[], timeout: number, limit: number, setup: string[] = []) => {
      if (closed) throw new Error("Coding workspace is closed.");
      const invocation = execute(bubblewrap, [...mount, ...setup, "--remount-ro", "/", "--", ...args], signal, timeout, limit);
      pending.add(invocation);
      return invocation.finally(() => pending.delete(invocation));
    };
    const prep = await run(["/usr/bin/python3", "-I", "/snapshot.py", gitLocation ? `/origin-git/${gitLocation}` : "/origin-git"], 35_000, 8_192,
      ["--ro-bind", root, "/source", "--ro-bind", commonDir, "/origin-git", "--ro-bind", snapshotScript, "/snapshot.py"]);
    const [head, base, omitted] = prep.stdout.trim().split(" ");
    if (prep.exitCode !== 0 || !sha.test(head ?? "") || !sha.test(base ?? "") || !/^\d+$/.test(omitted ?? "")) {
      throw new Error(`Could not prepare a sandboxed source snapshot. ${prep.error ?? (prep.stderr.split("\n").find(line => line.startsWith("bwrap:"))?.slice(0, 240) || "Check Bubblewrap, Python, Git and the tracked-source snapshot limits.")}`);
    }
    let commands = 0;
    let busy = false;
    const limited = ["/usr/bin/prlimit", "--nofile=128:128", "--cpu=30:30", "--fsize=67108864:67108864", "--nproc=256:256", "--"];
    return {
      head, omitted: Number(omitted), close,
      async shell(command) {
        if (typeof command !== "string" || !command.trim() || command.length > 4_000 || command.includes("\0")) throw new Error("Provide a nonempty command up to 4,000 characters.");
        if (busy || commands >= 40) throw new Error("Worker command is busy or its 40-command limit was reached.");
        commands++;
        busy = true;
        try { return await run([...limited, "/bin/sh", "-c", command], shellTimeout, shellOutput); }
        finally { busy = false; }
      },
      async patch() {
        const capture = await run([...limited, "/bin/sh", "-c", 'git -c core.hooksPath=/dev/null -c core.fsmonitor=false add -A -- . && exec git --no-pager --no-replace-objects --literal-pathspecs diff --cached --no-ext-diff --no-textconv --no-color --no-renames "$1" --',
          "capture", base], shellTimeout, patchLimit);
        if (capture.exitCode !== 0) return { patchIssue: capture.error ?? "Could not capture the worker patch." };
        if (/^Binary files .* differ$/m.test(capture.stdout)) return { patchIssue: "The worker changed binary files; no complete text patch is available." };
        return { patch: capture.stdout };
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

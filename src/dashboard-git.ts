import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { randomBytes } from "node:crypto";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

const MAX_OUTPUT = 2 * 1024 * 1024;
const MAX_PATCH = 256 * 1024;
const MAX_PATCH_LINES = 4000;
const PAGE_SIZE = 40;
const MAX_HISTORY = 200;
const MAX_FILES = 500;
const MAX_SNAPSHOTS = 16;
const MAX_VIEWS = 8;
const SNAPSHOT_TTL = 10 * 60_000;
type Branch = { key: string; name: string; kind: "local" | "remote"; ref: string; tip: string };
type LocalFile = { path: string; kind: "staged" | "unstaged" | "untracked"; status: string };
type LocalView = { cwd: string; scopeKey?: string; root: string; gitDir: string; commonDir: string; gitDev: number; gitIno: number; expires: number; files: Map<string, LocalFile> };
type Snapshot = {
  cwd: string; root: string; gitDir: string; defaultView?: string; gitDev: number; gitIno: number; expires: number;
  branches: Map<string, Branch>; views: Map<string, string>; commits: Map<string, Set<string>>;
  files: Map<string, { commit: string; parent?: string; path: string; status: string }>;
  cursors: Map<string, { view: string; skip: number }>;
};
let activeProcesses = 0;

function treePair(parent: string | undefined, commit: string) {
  return parent ? [parent, commit] : ["--root", commit];
}

function git(cwd: string, args: string[], limit = MAX_OUTPUT): Promise<Buffer> {
  if (activeProcesses >= 4) return Promise.reject(new Error("Git is busy; try again shortly."));
  activeProcesses++;
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
    Object.assign(env, {
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1",
      GIT_ALLOW_PROTOCOL: "", // Deny all transports, regardless of repository protocol.*.allow.
      GIT_CONFIG_COUNT: "5", GIT_CONFIG_KEY_4: "core.fsmonitor", GIT_CONFIG_VALUE_4: "false", GIT_CONFIG_KEY_0: "core.quotepath", GIT_CONFIG_VALUE_0: "false",
      GIT_CONFIG_KEY_1: "diff.external", GIT_CONFIG_VALUE_1: "", GIT_CONFIG_KEY_2: "protocol.allow", GIT_CONFIG_VALUE_2: "never",
      GIT_CONFIG_KEY_3: "fetch.recurseSubmodules", GIT_CONFIG_VALUE_3: "false",
    });
    let child;
    try { child = spawn("git", ["--no-pager", "--no-replace-objects", ...args], { cwd, env, stdio: ["ignore", "pipe", "ignore"], windowsHide: true }); }
    catch { activeProcesses--; reject(new Error("Git is unavailable.")); return; }
    const chunks: Buffer[] = []; let size = 0; let settled = false;
    const finish = (error?: Error, data?: Buffer) => {
      if (settled) return; settled = true; activeProcesses--; clearTimeout(timer);
      error ? reject(error) : resolve(data!);
    };
    const timer = setTimeout(() => { child.kill("SIGKILL"); finish(new Error("Git request timed out.")); }, 4000);
    child.stdout.on("data", (chunk: Buffer) => { size += chunk.length; if (size > limit) { child.kill("SIGKILL"); finish(new Error("Git output limit exceeded.")); } else chunks.push(chunk); });
    child.on("error", () => finish(new Error("Git is unavailable.")));
    child.on("close", (code) => code === 0 ? finish(undefined, Buffer.concat(chunks)) : finish(new Error("Git could not read this repository.")));
  });
}
const text = (buffer: Buffer) => buffer.toString("utf8");
const gitPath = (buffer: Buffer) => resolve(text(buffer).replace(/\r?\n$/, ""));
const token = (bytes = 18) => randomBytes(bytes).toString("hex");
function nulUtf8(buffer: Buffer): string[] {
  const fields = buffer.toString("latin1").split("\0").filter(Boolean);
  return fields.map((field) => {
    const bytes = Buffer.from(field, "latin1");
    const value = bytes.toString("utf8");
    if (!Buffer.from(value, "utf8").equals(bytes)) throw new Error("Git returned a path that cannot be represented safely.");
    return value;
  });
}
const isUtf8 = (buffer: Buffer) => Buffer.from(buffer.toString("utf8"), "utf8").equals(buffer);
async function cleanFilterOverrides(root: string): Promise<string[]> {
  // Read the complete local config in a bounded, NUL-delimited form. Any read/parse/limit failure
  // fails closed; silently proceeding could execute a repository-defined clean filter in status.
  const output = await git(root, ["config", "--null", "--list"], 128 * 1024);
  const records = output.toString("latin1").split("\0").filter(Boolean);
  const keys = new Set<string>();
  for (const record of records) {
    const split = record.indexOf("\n");
    if (split <= 0) throw new Error("Repository Git configuration could not be inspected safely.");
    const keyBytes = Buffer.from(record.slice(0, split), "latin1");
    const key = keyBytes.toString("utf8");
    if (!Buffer.from(key, "utf8").equals(keyBytes)) throw new Error("Repository Git configuration could not be inspected safely.");
    const normalized = key.toLowerCase();
    if (normalized.startsWith("filter.") && (normalized.endsWith(".clean") || normalized.endsWith(".process"))) {
      if (!/^filter\.[a-z0-9._-]+\.(?:clean|process)$/.test(normalized)) throw new Error("Repository filter configuration is unsupported.");
      if (normalized.endsWith(".process")) throw new Error("This worktree uses a Git process filter; inspection is unavailable to avoid running repository-configured helpers.");
      keys.add(normalized);
    }
  }
  return [...keys].flatMap(key => ["-c", `${key}=`]);
}

export function createDashboardGit(worktreeDescriptions: ReadonlyMap<string, string> = new Map()) {
  const snapshots = new Map<string, Snapshot>();
  const localViews = new Map<string, LocalView>();
  function remember(id: string, snapshot: Snapshot) {
    snapshots.delete(id); snapshots.set(id, snapshot);
    for (const [key, value] of snapshots) if (value.expires < Date.now()) snapshots.delete(key);
    while (snapshots.size > MAX_SNAPSHOTS) snapshots.delete(snapshots.keys().next().value!);
  }
  async function fresh(id: unknown, cwd: string): Promise<Snapshot> {
    const s = typeof id === "string" ? snapshots.get(id) : undefined;
    if (!s || s.cwd !== cwd || s.expires < Date.now()) { if (typeof id === "string") snapshots.delete(id); throw new Error("Git view expired; reopen the branch panel."); }
    // Revalidate the same repository before using stored commit/file identities. Never let a replaced
    // repository resolve an old path/ref through its current HEAD or a parent fallback.
    try {
      const [rootBuf, gitDirBuf] = await Promise.all([git(cwd, ["rev-parse", "--show-toplevel"]), git(cwd, ["rev-parse", "--absolute-git-dir"])]);
      const root = gitPath(rootBuf); const gitDir = gitPath(gitDirBuf);
      const info = await stat(gitDir);
      if (root !== s.root || gitDir !== s.gitDir || info.dev !== s.gitDev || info.ino !== s.gitIno) throw new Error();
    } catch { snapshots.delete(String(id)); throw new Error("Repository changed or is unavailable; reopen the branch panel."); }
    s.expires = Date.now() + SNAPSHOT_TTL;
    snapshots.delete(String(id)); snapshots.set(String(id), s);
    return s;
  }
  return async function dashboardGit(cwd: string, body: any, chat?: { cwd: string; key?: string }): Promise<any> {
    if (chat && cwd === chat.cwd) {
      try {
        const requestedRoot = gitPath(await git(chat.cwd, ["rev-parse", "--show-toplevel"]));
        const canonicalRoot = await realpath(requestedRoot);
        const worktrees = text(await git(chat.cwd, ["worktree", "list", "--porcelain", "-z"], 256 * 1024)).split("\0\0")
          .map((record) => record.split("\0")[0]?.slice("worktree ".length));
        if (!worktrees.includes(canonicalRoot)) throw new Error("Not a registered worktree");
        cwd = canonicalRoot;
      } catch {
        if (body.action === "repo" || body.action === "worktrees") return { state: "not-repo" };
        throw new Error("The scoped chat directory is no longer a Git worktree.");
      }
    }
    if (!(await stat(cwd).then((s) => s.isDirectory(), () => false))) return { state: "missing" };
    if (body.action === "worktrees") {
      const root = await git(cwd, ["rev-parse", "--show-toplevel"]).then(gitPath, () => undefined);
      if (!root || root !== await realpath(cwd)) return { state: "not-repo" };
      const raw = text(await git(cwd, ["worktree", "list", "--porcelain", "-z"], 256 * 1024));
      const worktrees = raw.split("\0\0").flatMap((record, index) => {
        const [location, ...fields] = record.split("\0");
        if (!location.startsWith("worktree ")) return [];
        const path = location.slice("worktree ".length);
        const branch = fields.find(field => field.startsWith("branch refs/heads/"))?.slice("branch refs/heads/".length);
        return [{ path, primary: index === 0, branch, description: worktreeDescriptions.get(path) }];
      });
      return { state: "ready", worktrees };
    }
    if (body.action === "repo") {
      try {
        const [rootBuf, gitDirBuf] = await Promise.all([git(cwd, ["rev-parse", "--show-toplevel"]), git(cwd, ["rev-parse", "--absolute-git-dir"])]);
        const root = gitPath(rootBuf); const gitDir = gitPath(gitDirBuf);
        if (root !== await realpath(cwd)) return { state: "not-repo" };
        const commonDirOutput = text(await git(cwd, ["rev-parse", "--git-common-dir"])).trim();
        const commonDir = await realpath(resolve(cwd, commonDirOutput));
        const gitInfo = await stat(gitDir);
        const head = text(await git(cwd, ["symbolic-ref", "-q", "HEAD"]).catch(() => Buffer.from(""))).trim();
        const headId = text(await git(cwd, ["rev-parse", "--verify", "HEAD"]).catch(() => Buffer.from(""))).trim();
        const raw = text(await git(cwd, ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(symref)%00", "refs/heads", "refs/remotes"], 512 * 1024));
        const branches: Branch[] = [];
        for (const record of raw.split("\n").filter(Boolean)) {
          const [ref, tip, symref] = record.split("\0");
          if (!ref || !tip || (symref && ref.startsWith("refs/remotes/"))) continue;
          const local = ref.startsWith("refs/heads/");
          branches.push({ key: token(), name: ref.slice((local ? "refs/heads/" : "refs/remotes/").length), kind: local ? "local" : "remote", ref, tip });
        }
        const snapshotId = token(24);
        const snapshot: Snapshot = { cwd, root, gitDir, gitDev: gitInfo.dev, gitIno: gitInfo.ino, expires: Date.now() + SNAPSHOT_TTL,
          branches: new Map(branches.map((b) => [b.key, b])), views: new Map(), commits: new Map(), files: new Map(), cursors: new Map() };
        const worktreeRecords = text(await git(cwd, ["worktree", "list", "--porcelain", "-z"], 256 * 1024)).split("\0\0")
          .map((record) => record.split("\0")).filter((fields) => fields[0]?.startsWith("worktree "));
        const primaryFields = worktreeRecords[0] ?? [];
        const primaryPath = primaryFields[0]?.slice("worktree ".length) ?? root;
        const primaryBranchRef = primaryFields.find((field) => field.startsWith("branch refs/heads/"))?.slice("branch refs/heads/".length);
        const primaryDetached = primaryFields.includes("detached");
        const primaryHead = primaryDetached ? text(await git(primaryPath, ["rev-parse", "--verify", "HEAD"]).catch(() => Buffer.from(""))).trim() : undefined;
        let chatWorktree: { path: string; branch?: string; detached?: boolean; head?: string } | null = null;
        let chatUnavailable = false;
        if (chat) {
          try {
            const chatRoot = gitPath(await git(chat.cwd, ["rev-parse", "--show-toplevel"]));
            const chatCommonOutput = text(await git(chat.cwd, ["rev-parse", "--git-common-dir"])).trim();
            const chatCommonDir = await realpath(resolve(chat.cwd, chatCommonOutput));
            if (chatCommonDir !== commonDir) throw new Error("Different repository");
            const chatPath = await realpath(chatRoot);
            const fields = worktreeRecords.find((record) => record[0] === `worktree ${chatPath}`);
            if (!fields) throw new Error("Not a registered worktree");
            const branchRef = fields.find((field) => field.startsWith("branch refs/heads/"))?.slice("branch refs/heads/".length);
            const detachedWorktree = fields.includes("detached");
            const chatHead = detachedWorktree ? text(await git(chat.cwd, ["rev-parse", "--verify", "HEAD"])).trim() : undefined;
            chatWorktree = { path: chatPath, branch: branchRef, detached: detachedWorktree, head: chatHead?.slice(0, 12) };
          } catch { chatUnavailable = true; }
        }
        const current = branches.find((b) => b.ref === head);
        const detached = !head && !!headId;
        const chatBranch = chatWorktree?.branch ? branches.find((b) => b.ref === `refs/heads/${chatWorktree!.branch}`) : undefined;
        const defaultView = token(); const defaultTip = chatBranch?.tip ?? current?.tip ?? (detached ? headId : "");
        if (defaultTip) { snapshot.defaultView = defaultView; snapshot.views.set(defaultView, defaultTip); }
        remember(snapshotId, snapshot);
        return { state: defaultTip ? "ready" : "unborn", snapshot: snapshotId,
          branches: branches.map(({ key, name, kind }) => ({ key, name, kind, current: !!current && key === current.key })),
          current: current?.name ?? (head.startsWith("refs/heads/") ? head.slice(11) : null), detached, head: detached ? headId.slice(0, 12) : undefined,
          checkout: { path: primaryPath, branch: primaryBranchRef ?? null, detached: primaryDetached,
            head: primaryHead ? primaryHead.slice(0, 12) : undefined },
          chatWorktree: chat ? (chatWorktree ? { ...chatWorktree } : { state: chatUnavailable ? "unavailable" : "unavailable" }) : null,
          defaultView: defaultTip ? defaultView : null,
          defaultBranch: chatBranch?.key ?? current?.key ?? null };
      } catch { return { state: "not-repo" }; }
    }
    if (body.action === "worktree-status" || body.action === "worktree-diff") {
      // Match the Worktrees-list boundary after scoped nested-cwd normalization. In particular, an
      // allowlisted nested cwd without its live chat scope must not use the parent repository's registry.
      const registryRoot = gitPath(await git(cwd, ["rev-parse", "--show-toplevel"]));
      if (registryRoot !== await realpath(cwd)) throw new Error("Choose the registered project root for this worktree inspection.");
      if (typeof body.worktree !== "string" || body.worktree.length > 4096 || /[\u0000-\u001f\u007f]/.test(body.worktree)) throw new Error("Choose a currently registered worktree.");
      const records = text(await git(cwd, ["worktree", "list", "--porcelain", "-z"], 256 * 1024)).split("\0\0")
        .map(record => record.split("\0"));
      const registered = records.find(fields => fields[0] === `worktree ${body.worktree}`);
      if (!registered || typeof body.worktree !== "string") throw new Error("Choose a currently registered worktree.");
      let root: string, gitDir: string, commonDir: string, gitInfo;
      try {
        root = gitPath(await git(body.worktree, ["rev-parse", "--show-toplevel"]));
        gitDir = gitPath(await git(body.worktree, ["rev-parse", "--absolute-git-dir"]));
        commonDir = await realpath(resolve(body.worktree, text(await git(body.worktree, ["rev-parse", "--git-common-dir"])).trim()));
        gitInfo = await stat(gitDir);
        if (root !== await realpath(body.worktree) || commonDir !== await realpath(resolve(cwd, text(await git(cwd, ["rev-parse", "--git-common-dir"])).trim()))) throw new Error();
      } catch { throw new Error("This registered worktree is unavailable or has changed."); }
      const cleanOverrides = await cleanFilterOverrides(root);
      if (body.action === "worktree-status") {
        const raw = await git(root, [...cleanOverrides, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"], 512 * 1024);
        const fields = nulUtf8(raw); const files: any[] = []; const selections = new Map<string, LocalFile>();
        let limited = false;
        for (const entry of fields) {
          if (files.length >= MAX_FILES) { limited = true; break; }
          if (entry.length < 4) continue;
          const xy = entry.slice(0, 2); const path = entry.slice(3);
          const kinds: LocalFile["kind"][] = xy === "??" ? ["untracked"] : [...(xy[0] !== " " ? ["staged" as const] : []), ...(xy[1] !== " " ? ["unstaged" as const] : [])];
          for (const kind of kinds) {
            if (files.length >= MAX_FILES) { limited = true; break; }
            const id = token(); const item = { path, kind, status: xy };
            selections.set(id, item); files.push({ id, path, kind, status: xy });
          }
        }
        const id = token(24);
        localViews.set(id, { cwd, scopeKey: chat?.key, root, gitDir, commonDir, gitDev: gitInfo.dev, gitIno: gitInfo.ino, expires: Date.now() + SNAPSHOT_TTL, files: selections });
        while (localViews.size > MAX_SNAPSHOTS) localViews.delete(localViews.keys().next().value!);
        for (const [key, value] of localViews) if (value.expires < Date.now()) localViews.delete(key);
        return { state: "ready", view: id, files, limited };
      }
      const view = typeof body.view === "string" ? localViews.get(body.view) : undefined;
      const file = view?.files.get(body.file);
      if (!view || view.cwd !== cwd || view.scopeKey !== chat?.key || view.root !== root || view.gitDir !== gitDir || view.commonDir !== commonDir || view.gitDev !== gitInfo.dev || view.gitIno !== gitInfo.ino || view.expires < Date.now() || !file) throw new Error("Worktree file selection expired; select the worktree again.");
      const freshStatus = await git(root, [...cleanOverrides, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"], 512 * 1024);
      const values = nulUtf8(freshStatus);
      const matching = values.find(entry => entry.length >= 4 && entry.slice(3) === file.path);
      if (!matching || !(file.kind === "untracked" ? matching.slice(0, 2) === "??" : file.kind === "staged" ? matching[0] !== " " && matching.slice(0, 2) !== "??" : matching[1] !== " " && matching.slice(0, 2) !== "??")) throw new Error("This file no longer has the selected change category.");
      try {
        let patch: Buffer;
        if (file.kind === "staged") {
          const pathspec = `:(literal)${file.path}`;
          const stagedStatus = file.status[0];
          if (!/^[ADMT]$/.test(stagedStatus)) return { state: "metadata-only" };
          const filters = [`--diff-filter=${stagedStatus}`];
          const selected = nulUtf8(await git(root, ["diff", "--cached", ...filters, "--name-only", "-z", "--no-renames", "--", pathspec], 32 * 1024));
          // Literal pathspecs can still cover descendants in file↔directory transitions.
          if (selected.length !== 1 || selected[0] !== file.path) return { state: "metadata-only" };
          patch = await git(root, ["diff", "--cached", ...filters, "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--", pathspec], MAX_PATCH + 1);
          const sections = text(patch).match(/^diff --git /gm) ?? [];
          if (sections.length !== 1) return { state: "metadata-only" };
        } else {
          // A tracked deletion has no live file to open; represent its working side as empty.
          let data: Buffer;
          if (matching[1] === "D") data = Buffer.alloc(0);
          else {
            const absolute = resolve(root, file.path);
            const target = await realpath(absolute);
            const rel = relative(root, target);
            if (target !== absolute || !rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return { state: "metadata-only" };
            // Reject every symlink component; O_NONBLOCK prevents a FIFO race from hanging open().
            let cursor = root;
            for (const part of file.path.split(/[\\/]/)) {
              if (!part || part === "." || part === "..") return { state: "metadata-only" };
              cursor = resolve(cursor, part);
              const component = await lstat(cursor);
              if (component.isSymbolicLink()) return { state: "metadata-only" };
            }
            // This implementation requires Linux procfs descriptor resolution. Other platforms return
            // metadata-only rather than assuming /dev/fd (or path checks) provide equivalent safety.
            if (process.platform !== "linux") return { state: "metadata-only" };
            const handle = await open(absolute, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
            try {
              // Resolve the opened descriptor before reading: if a parent was swapped to a symlink
              // between lstat and open, fail closed rather than read the redirected target.
              let openedPath: string;
              try { openedPath = await realpath(`/proc/self/fd/${handle.fd}`); }
              catch { return { state: "metadata-only" }; }
              const openedRelative = relative(root, openedPath);
              if (openedPath !== target || !openedRelative || openedRelative === ".." || openedRelative.startsWith(`..${sep}`) || isAbsolute(openedRelative)) return { state: "metadata-only" };
              const info = await handle.stat(); if (!info.isFile() || info.size > MAX_PATCH) return { state: "too-large" };
              const chunks: Buffer[] = []; let size = 0; const chunk = Buffer.alloc(16 * 1024);
              while (true) { const { bytesRead } = await handle.read(chunk, 0, chunk.length, null); if (!bytesRead) break; size += bytesRead; if (size > MAX_PATCH) return { state: "too-large" }; chunks.push(Buffer.from(chunk.subarray(0, bytesRead))); }
              data = Buffer.concat(chunks, size);
            } finally { await handle.close(); }
          }
          if (data.includes(0) || !isUtf8(data)) return { state: "binary" };
          let old = Buffer.alloc(0);
          if (file.kind !== "untracked") {
            try { old = await git(root, ["show", `:${file.path}`], MAX_PATCH + 1); }
            catch (error) { return error instanceof Error && error.message.includes("output limit") ? { state: "too-large" } : { state: "metadata-only" }; }
            if (old.length > MAX_PATCH) return { state: "too-large" };
            if (old.includes(0) || !isUtf8(old)) return { state: "binary" };
          }
          const splitLines = (buffer: Buffer) => {
            if (!buffer.length) return [];
            const lines = buffer.toString("utf8").split("\n");
            if (buffer[buffer.length - 1] === 10) lines.pop();
            return lines;
          };
          const before = splitLines(old); const after = splitLines(data);
          if (before.length + after.length > MAX_PATCH_LINES) return { state: "too-large" };
          const hasOldFinalNewline = old.length > 0 && old[old.length - 1] === 10;
          const hasNewFinalNewline = data.length > 0 && data[data.length - 1] === 10;
          const range = (start: number, count: number) => `${count === 0 ? start : start + 1}${count === 1 ? "" : `,${count}`}`;
          const lines = [`diff --git a/${file.path} b/${file.path}`, `--- ${file.kind === "untracked" ? "/dev/null" : `a/${file.path}`}`, `+++ b/${file.path}`, `@@ -${range(0, before.length)} +${range(0, after.length)} @@`];
          for (let index = 0; index < before.length; index++) { lines.push(`-${before[index]}`); if (index === before.length - 1 && !hasOldFinalNewline) lines.push("\\ No newline at end of file"); }
          for (let index = 0; index < after.length; index++) { lines.push(`+${after[index]}`); if (index === after.length - 1 && !hasNewFinalNewline) lines.push("\\ No newline at end of file"); }
          patch = Buffer.from(lines.join("\n") + "\n");
        }
        if (patch.length > MAX_PATCH) return { state: "too-large" };
        const value = text(patch);
        if (value.split("\n", MAX_PATCH_LINES + 2).length > MAX_PATCH_LINES + 1) return { state: "too-large" };
        if (/^Binary files |^GIT binary patch/m.test(value)) return { state: "binary" };
        return value ? { state: "ready", patch: value } : { state: "metadata-only" };
      } catch (error) { if (error instanceof Error && error.message.includes("output limit")) return { state: "too-large" }; throw error; }
    }
    const snapshot = await fresh(body.snapshot, cwd);
    const read = (args: string[], limit?: number) => git(cwd, [`--git-dir=${snapshot.gitDir}`, `--work-tree=${snapshot.root}`, ...args], limit);
    if (body.action === "history") {
      let view = body.view; let skip = 0;
      if (body.after !== undefined) {
        const cursor = typeof body.after === "string" ? snapshot.cursors.get(body.after) : undefined;
        if (!cursor || (typeof view === "string" && cursor.view !== view)) throw new Error("History continuation expired; reopen the branch panel.");
        view = cursor.view; skip = cursor.skip;
      } else if (typeof view !== "string" || !snapshot.views.has(view)) {
        const branch = snapshot.branches.get(body.branch);
        if (!branch) throw new Error("Choose a branch from the current repository view.");
        view = [...snapshot.views].find(([, tip]) => tip === branch.tip)?.[0];
        if (!view) {
          if (snapshot.views.size >= MAX_VIEWS) {
            const oldest = [...snapshot.views.keys()].find(key => key !== snapshot.defaultView)!;
            snapshot.views.delete(oldest); snapshot.commits.delete(oldest);
            for (const [key, cursor] of snapshot.cursors) if (cursor.view === oldest) snapshot.cursors.delete(key);
          }
          view = token(); snapshot.views.set(view, branch.tip);
        }
      }
      const tip = snapshot.views.get(view!);
      if (!tip) throw new Error("Branch view expired; reopen the branch panel.");
      if (skip >= MAX_HISTORY) return { state: "ready", view, commits: [], next: null, hasMore: true, limit: PAGE_SIZE, historyLimit: MAX_HISTORY };
      const count = PAGE_SIZE + 1;
      const output = text(await read(["log", "--topo-order", `--max-count=${count}`, `--skip=${skip}`, "--format=%H%x00%P%x00%h%x00%s%x00%an", tip]));
      const rows = output.split("\n").filter(Boolean).map((line) => { const [id, parents, shortHash, subject, author] = line.split("\0"); return { id, parents: parents ? parents.split(" ") : [], shortHash, subject, author }; });
      const more = rows.length > PAGE_SIZE;
      const page = rows.slice(0, PAGE_SIZE); const known = snapshot.commits.get(view!) ?? new Set<string>();
      if (!snapshot.views.has(view!)) throw new Error("Branch view expired; choose the branch again.");
      page.forEach((row) => known.add(row.id)); snapshot.commits.set(view!, known);
      let next: string | null = null;
      if (more && skip + PAGE_SIZE < MAX_HISTORY) {
        const nextSkip = skip + PAGE_SIZE;
        next = [...snapshot.cursors].find(([, cursor]) => cursor.view === view && cursor.skip === nextSkip)?.[0] ?? token();
        snapshot.cursors.set(next, { view: view!, skip: nextSkip });
      }
      return { state: "ready", view, commits: page, next, hasMore: more, limit: PAGE_SIZE, historyLimit: MAX_HISTORY };
    }
    if (body.action === "files") {
      const view = body.view; const commit = body.commit;
      if (typeof view !== "string" || !snapshot.commits.get(view)?.has(commit)) throw new Error("Commit is not part of this loaded history.");
      const c = text(await read(["show", "-s", "--format=%P", commit])).trim();
      const parents = c ? c.split(" ") : []; const parent = parents[0];
      const comparison = parents.length > 1 ? "first-parent" : parents.length ? "parent" : "root";
      const raw = await read(["diff-tree", "--no-commit-id", "--name-status", "-r", "-z", "--no-renames", ...treePair(parent, commit)], 512 * 1024);
      const fields = raw.toString("latin1").split("\0").filter(Boolean); const files = [] as any[];
      let limited = false;
      for (let i = 0; i + 1 < fields.length; i += 2) {
        if (files.length >= MAX_FILES) { limited = true; break; }
        const status = fields[i];
        const pathBytes = Buffer.from(fields[i + 1], "latin1");
        const path = text(pathBytes);
        if (!Buffer.from(path).equals(pathBytes)) { limited = true; continue; }
        const id = token(); snapshot.files.set(id, { commit, parent, path, status }); files.push({ id, path, status });
      }
      while (snapshot.files.size > MAX_FILES) snapshot.files.delete(snapshot.files.keys().next().value!);
      return { state: "ready", comparison, files, limited };
    }
    if (body.action === "diff") {
      const file = snapshot.files.get(body.file);
      if (!file) throw new Error("Choose a file from this commit.");
      try {
        // In a file↔directory transition descendants have the opposite status.
        // Filter them out, then verify the literal pathspec selects only this file.
        if (!/^[ADMT]$/.test(file.status)) return { state: "metadata-only" };
        const common = ["diff-tree", "--no-commit-id", "-r", "--no-ext-diff", "--no-textconv", "--no-renames", `--diff-filter=${file.status}`];
        const target = [...treePair(file.parent, file.commit), "--", `:(literal)${file.path}`];
        const selected = text(await read([...common, "--name-only", "-z", ...target], 32 * 1024)).split("\0").filter(Boolean);
        if (selected.length !== 1 || selected[0] !== file.path) return { state: "metadata-only" };
        const patch = await read([...common, "--no-color", "--src-prefix=a/", "--dst-prefix=b/", "--submodule=short", "--unified=3", ...target], MAX_PATCH + 1);
        if (patch.length > MAX_PATCH) return { state: "too-large" };
        const value = text(patch);
        if (value.split("\n", MAX_PATCH_LINES + 2).length > MAX_PATCH_LINES + 1) return { state: "too-large" };
        if (/^Binary files |^GIT binary patch/m.test(value)) return { state: "binary" };
        return value ? { state: "ready", patch: value } : { state: "metadata-only" };
      } catch (error) { if (error instanceof Error && error.message.includes("output limit")) return { state: "too-large" }; throw error; }
    }
    throw new Error("Unknown Git action.");
  };
}

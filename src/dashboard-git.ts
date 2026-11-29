import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";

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

export function createDashboardGit(worktreeDescriptions: ReadonlyMap<string, string> = new Map()) {
  const snapshots = new Map<string, Snapshot>();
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
  return async function dashboardGit(cwd: string, body: any, chat?: { cwd: string }): Promise<any> {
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

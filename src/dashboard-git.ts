import { execFile, spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { randomBytes } from "node:crypto";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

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
type RootIdentity = { dev: bigint; ino: bigint };
type LocalView = { cwd: string; scopeKey?: string; root: string; rootIdentity: RootIdentity; gitDir: string; commonDir: string; gitDev: number; gitIno: number; expires: number; files: Map<string, LocalFile> };
type FileBytes = Buffer | { state: "metadata-only" | "too-large" };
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
const outputLimited = (error: unknown) => error instanceof Error && error.message.includes("output limit");
const sameIdentity = (a: RootIdentity, b: RootIdentity) => a.dev === b.dev && a.ino === b.ino;
const conflict = /^(?:DD|AU|UD|UA|DU|AA|UU)$/;
function canRequestContents(kind: LocalFile["kind"], status: string) {
  return kind === "untracked" ? status === "??" : !conflict.test(status) && /^[AMT]$/.test(status[kind === "staged" ? 0 : 1]);
}
function splitLines(buffer: Buffer) {
  if (!buffer.length) return [];
  const lines = text(buffer).split("\n");
  if (buffer[buffer.length - 1] === 10) lines.pop();
  return lines;
}
function contentsResult(data: FileBytes) {
  if (!Buffer.isBuffer(data)) return data;
  if (data.length > MAX_PATCH) return { state: "too-large" };
  if (data.includes(0) || !isUtf8(data)) return { state: "binary" };
  if (splitLines(data).length > MAX_PATCH_LINES) return { state: "too-large" };
  return { state: "ready", text: text(data) };
}
async function readIndexContents(root: string, gitDir: string, path: string): Promise<FileBytes> {
  const read = (args: string[], limit: number) => git(root, [`--git-dir=${gitDir}`, `--work-tree=${root}`, ...args], limit);
  try {
    const entries = nulUtf8(await read(["ls-files", "--stage", "-z", "--", `:(literal)${path}`], 32 * 1024));
    // Even literal pathspecs can select descendants. A tab in the filename is
    // literal; only the first tab separates the fixed index header from the path.
    const exact = entries.filter(entry => entry.slice(entry.indexOf("\t") + 1) === path && entry.includes("\t"));
    if (exact.length !== 1) return { state: "metadata-only" };
    const oid = /^100(?:644|755) ([0-9a-f]{40}|[0-9a-f]{64}) 0$/.exec(exact[0].slice(0, exact[0].indexOf("\t")))?.[1];
    if (!oid || text(await read(["cat-file", "-t", oid], 128)) !== "blob\n") return { state: "metadata-only" };
    return await read(["cat-file", "blob", oid], MAX_PATCH);
  } catch (error) { return { state: outputLimited(error) ? "too-large" : "metadata-only" }; }
}
const darwinReader = fileURLToPath(new URL("./native/dashboard-git-read-darwin", import.meta.url));
function readDarwinFile(root: string, path: string, identity: RootIdentity): Promise<FileBytes> {
  if (activeProcesses >= 4) return Promise.reject(new Error("Git is busy; try again shortly."));
  activeProcesses++;
  return new Promise((complete) => {
    // Fixed executable under the trusted extension directory, never PATH or
    // the inspected checkout. No repo cwd, inherited loader environment, or shell.
    execFile(darwinReader, [root, path, String(identity.dev), String(identity.ino)], {
      cwd: "/", env: {}, encoding: "buffer", maxBuffer: MAX_PATCH, timeout: 4000, killSignal: "SIGKILL",
    }, (error, data) => {
      activeProcesses--;
      complete(error ? { state: error.code === 3 ? "too-large" : "metadata-only" } : data);
    });
  });
}
async function readLiveFile(root: string, path: string, identity: RootIdentity): Promise<FileBytes> {
  const parts = path.split("/");
  if (parts.some(part => !part || part === "." || part === "..")) return { state: "metadata-only" };
  if (process.platform === "darwin") return readDarwinFile(root, path, identity);
  if (process.platform !== "linux") return { state: "metadata-only" };
  try {
    const absolute = resolve(root, path);
    const target = await realpath(absolute);
    const contained = (candidate: string) => {
      const rel = relative(root, candidate);
      return !!rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
    };
    if (target !== absolute || !contained(target)) return { state: "metadata-only" };
    let cursor = root;
    for (const part of parts) {
      cursor = resolve(cursor, part);
      if ((await lstat(cursor)).isSymbolicLink()) return { state: "metadata-only" };
    }
    // Keep Linux's procfs descriptor proof. O_NONBLOCK handles a raced FIFO;
    // path checks alone do not authorize reading from an opened file.
    const handle = await open(absolute, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    try {
      const openedPath = await realpath(`/proc/self/fd/${handle.fd}`);
      if (openedPath !== target || !contained(openedPath) || !sameIdentity(await lstat(root, { bigint: true }), identity)) return { state: "metadata-only" };
      const info = await handle.stat();
      if (!info.isFile()) return { state: "metadata-only" };
      if (info.size > MAX_PATCH) return { state: "too-large" };
      const chunks: Buffer[] = []; let size = 0;
      const chunk = Buffer.alloc(16 * 1024);
      while (true) {
        const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, MAX_PATCH + 1 - size), null);
        if (!bytesRead) return Buffer.concat(chunks, size);
        size += bytesRead;
        if (size > MAX_PATCH) return { state: "too-large" };
        chunks.push(Buffer.from(chunk.subarray(0, bytesRead)));
      }
    } finally { await handle.close(); }
  } catch { return { state: "metadata-only" }; }
}
export async function readDashboardReviewText(root: string, path: string): Promise<{ state: "ready"; text: string } | { state: "metadata-only" | "too-large" | "binary" }> {
  try {
    const info = await lstat(root, { bigint: true });
    if (!info.isDirectory()) return { state: "metadata-only" };
    const value = await readLiveFile(root, path, { dev: info.dev, ino: info.ino });
    if (!Buffer.isBuffer(value)) return value;
    return contentsResult(value);
  } catch { return { state: "metadata-only" }; }
}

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

const localWorktreeLabels = async (root: string) => {
  const raw = await git(root, ["config", "--local", "--no-includes", "--null", "--get-regexp", "^(pi-chat-worktree\\..*\\.(name|description)|branch\\..*\\.description)$"], 128 * 1024)
    .catch(() => Buffer.alloc(0));
  const labels = new Map<string, string>();
  for (const field of text(raw).split("\0")) {
    const split = field.indexOf("\n");
    if (split < 1) continue;
    const value = field.slice(split + 1).trim().split(/\r?\n/, 1)[0].trim();
    if (value && !/[\u0000-\u001f\u007f-\u009f]/.test(value)) labels.set(field.slice(0, split), value.slice(0, 240));
  }
  return labels;
};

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
      const labels = await localWorktreeLabels(root);
      const worktrees = raw.split("\0\0").flatMap((record, index) => {
        const [location, ...fields] = record.split("\0");
        if (!location.startsWith("worktree ")) return [];
        const path = location.slice("worktree ".length);
        const branch = fields.find(field => field.startsWith("branch refs/heads/"))?.slice("branch refs/heads/".length);
        const labelKey = `pi-chat-worktree.${path}`;
        const taskName = labels.get(`${labelKey}.name`);
        const description = labels.get(`${labelKey}.description`) || worktreeDescriptions.get(path) || (branch ? labels.get(`branch.${branch}.description`) : undefined);
        return [{ path, primary: index === 0, branch, taskName, description }];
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
    if (body.action === "worktree-status" || body.action === "worktree-diff" || body.action === "worktree-contents") {
      // Match the Worktrees-list boundary after scoped nested-cwd normalization. In particular, an
      // allowlisted nested cwd without its live chat scope must not use the parent repository's registry.
      const registryRoot = gitPath(await git(cwd, ["rev-parse", "--show-toplevel"]));
      if (registryRoot !== await realpath(cwd)) throw new Error("Choose the registered project root for this worktree inspection.");
      if (typeof body.worktree !== "string" || body.worktree.length > 4096 || /[\u0000-\u001f\u007f]/.test(body.worktree)) throw new Error("Choose a currently registered worktree.");
      const records = text(await git(cwd, ["worktree", "list", "--porcelain", "-z"], 256 * 1024)).split("\0\0")
        .map(record => record.split("\0"));
      const registered = records.find(fields => fields[0] === `worktree ${body.worktree}`);
      if (!registered || typeof body.worktree !== "string") throw new Error("Choose a currently registered worktree.");
      // The registry pathname itself is the authorization boundary. Resolving it
      // into a different root would authorize a symlink's destination, even for a
      // fresh view, if that destination reuses the linked checkout's .git file.
      const root = process.platform === "win32" ? resolve(body.worktree) : body.worktree;
      const inspectRoot = async () => {
        const info = await lstat(root, { bigint: true });
        if (!info.isDirectory() || await realpath(root) !== root) throw new Error();
        return info;
      };
      let rootIdentity: RootIdentity, gitDir: string, commonDir: string, gitInfo;
      try {
        const initialRoot = await inspectRoot();
        if (root !== gitPath(await git(root, ["rev-parse", "--show-toplevel"]))) throw new Error();
        gitDir = gitPath(await git(root, ["rev-parse", "--absolute-git-dir"]));
        commonDir = await realpath(resolve(root, text(await git(root, ["rev-parse", "--git-common-dir"])).trim()));
        gitInfo = await stat(gitDir);
        if (commonDir !== await realpath(resolve(cwd, text(await git(cwd, ["rev-parse", "--git-common-dir"])).trim()))) throw new Error();
        if (!sameIdentity(initialRoot, await inspectRoot())) throw new Error();
        rootIdentity = { dev: initialRoot.dev, ino: initialRoot.ino };
      } catch { throw new Error("This registered worktree is unavailable or has changed."); }
      const rootStillCurrent = () => inspectRoot().then(info => sameIdentity(rootIdentity, info), () => false);
      const cleanOverrides = await cleanFilterOverrides(root);
      if (!await rootStillCurrent()) throw new Error("This registered worktree has changed.");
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
            selections.set(id, item); files.push({ id, path, kind, status: xy, canRequestContents: canRequestContents(kind, xy) });
          }
        }
        let removalFrom: string | undefined;
        if (process.platform !== "win32" && !chat && !raw.length && !cleanOverrides.length && root !== registryRoot && registered !== records[0] &&
            registered.some(field => field.startsWith("branch refs/heads/")) && !registered.some(field => /^(?:locked|prunable)(?: |$)/.test(field))) {
          // This only controls a clipboard suggestion; it never authorizes filesystem changes.
          const eligible = await (async () => {
            const index = nulUtf8(await git(root, ["ls-files", "-v", "--stage", "-z"], 512 * 1024));
            if (!index.every(entry => /^H (?:100644|100755|120000) [0-9a-f]+ 0\t/.test(entry))) return false;
            return !(await git(root, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"], 512 * 1024)).length;
          })().catch(() => false);
          if (eligible) removalFrom = registryRoot;
        }
        if (!await rootStillCurrent()) throw new Error("This registered worktree has changed.");
        const id = token(24);
        localViews.set(id, { cwd, scopeKey: chat?.key, root, rootIdentity, gitDir, commonDir, gitDev: gitInfo.dev, gitIno: gitInfo.ino, expires: Date.now() + SNAPSHOT_TTL, files: selections });
        while (localViews.size > MAX_SNAPSHOTS) localViews.delete(localViews.keys().next().value!);
        for (const [key, value] of localViews) if (value.expires < Date.now()) localViews.delete(key);
        return { state: "ready", view: id, files, limited, removalFrom };
      }
      const view = typeof body.view === "string" ? localViews.get(body.view) : undefined;
      const file = view?.files.get(body.file);
      if (!view || view.cwd !== cwd || view.scopeKey !== chat?.key || view.root !== root || !sameIdentity(view.rootIdentity, rootIdentity) || view.gitDir !== gitDir || view.commonDir !== commonDir || view.gitDev !== gitInfo.dev || view.gitIno !== gitInfo.ino || view.expires < Date.now() || !file) throw new Error("Worktree file selection expired; select the worktree again.");
      const freshStatus = await git(root, [...cleanOverrides, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"], 512 * 1024);
      if (!await rootStillCurrent()) throw new Error("This registered worktree has changed.");
      const values = nulUtf8(freshStatus);
      const matching = values.find(entry => entry.length >= 4 && entry.slice(3) === file.path &&
        (file.kind === "untracked" ? entry.startsWith("??") : !entry.startsWith("??") && entry[file.kind === "staged" ? 0 : 1] !== " "));
      if (!matching) throw new Error("This file no longer has the selected change category.");
      if (body.action === "worktree-contents") {
        if (!canRequestContents(file.kind, file.status) || !canRequestContents(file.kind, matching.slice(0, 2))) return { state: "metadata-only" };
        const data = file.kind === "staged" ? await readIndexContents(root, view.gitDir, file.path) : await readLiveFile(root, file.path, view.rootIdentity);
        if (!await rootStillCurrent()) return { state: "metadata-only" };
        return contentsResult(data);
      }
      try {
        let patch: Buffer;
        if (file.kind === "staged") {
          const pathspec = `:(literal)${file.path}`;
          const stagedStatus = file.status[0];
          if (!/^[ADMT]$/.test(stagedStatus)) return { state: "metadata-only" };
          const filters = [`--diff-filter=${stagedStatus}`];
          const selected = nulUtf8(await git(root, ["diff", "--cached", ...filters, "--name-only", "-z", "--no-ext-diff", "--no-textconv", "--no-renames", "--", pathspec], 32 * 1024));
          // Literal pathspecs can still cover descendants in file↔directory transitions.
          if (selected.length !== 1 || selected[0] !== file.path) return { state: "metadata-only" };
          patch = await git(root, ["diff", "--cached", ...filters, "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--", pathspec], MAX_PATCH + 1);
          const sections = text(patch).match(/^diff --git /gm) ?? [];
          if (sections.length !== 1) return { state: "metadata-only" };
        } else {
          // A tracked deletion has no live file to open; represent its working side as empty.
          const data = matching[1] === "D" ? Buffer.alloc(0) : await readLiveFile(root, file.path, view.rootIdentity);
          if (!Buffer.isBuffer(data)) return data;
          if (data.includes(0) || !isUtf8(data)) return { state: "binary" };
          let old = Buffer.alloc(0);
          if (file.kind !== "untracked") {
            // Explicit stage 0 keeps a literal path starting with e.g. '0:' from
            // being reinterpreted as a stage selector in an object expression.
            try { old = await git(root, ["show", `:0:${file.path}`], MAX_PATCH + 1); }
            catch (error) { return { state: outputLimited(error) ? "too-large" : "metadata-only" }; }
            if (old.length > MAX_PATCH) return { state: "too-large" };
            if (old.includes(0) || !isUtf8(old)) return { state: "binary" };
          }
          const before = splitLines(old); const after = splitLines(data);
          if (before.length + after.length > MAX_PATCH_LINES) return { state: "too-large" };
          const hasOldFinalNewline = old.length > 0 && old[old.length - 1] === 10;
          const hasNewFinalNewline = data.length > 0 && data[data.length - 1] === 10;
          const range = (start: number, count: number) => `${count === 0 ? start : start + 1}${count === 1 ? "" : `,${count}`}`;
          const headerPath = (prefix: string) => {
            const value = `${prefix}/${file.path}`;
            return /[\u0001-\u001f\u007f"\\]/.test(value) ? JSON.stringify(value) : value;
          };
          const lines = [`diff --git ${headerPath("a")} ${headerPath("b")}`, `--- ${file.kind === "untracked" ? "/dev/null" : headerPath("a")}`, `+++ ${headerPath("b")}`, `@@ -${range(0, before.length)} +${range(0, after.length)} @@`];
          for (let index = 0; index < before.length; index++) { lines.push(`-${before[index]}`); if (index === before.length - 1 && !hasOldFinalNewline) lines.push("\\ No newline at end of file"); }
          for (let index = 0; index < after.length; index++) { lines.push(`+${after[index]}`); if (index === after.length - 1 && !hasNewFinalNewline) lines.push("\\ No newline at end of file"); }
          patch = Buffer.from(lines.join("\n") + "\n");
        }
        if (!await rootStillCurrent()) return { state: "metadata-only" };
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

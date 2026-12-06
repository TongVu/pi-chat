import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fsyncSync, linkSync, openSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { access, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { readPiSession } from "./session-explorer.ts";

export const HANDOFF_TEXT_LIMIT = 32 * 1024;
export const HANDOFF_BODY_LIMIT = HANDOFF_TEXT_LIMIT * 6 + 8192; // JSON escape expansion + metadata
const ttl = 90_000;
const attemptPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const secretPattern = /^[0-9a-f]{64}$/;
const loopbackPattern = /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/;
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const secret = () => randomBytes(32).toString("hex");
const noProject = "Could not verify the Main project checkout. Open /chat from Pi in the main project directory, not a linked or Teams worktree, then retry.";
const noStore = "Could not verify the source chat’s session store. Reopen this chat in Pi with its original writable --session-dir and retry.";
const stale = "This continuation expired or is no longer available. Check Terminal, then confirm a new attempt if needed.";

type Project = { directory: string; projectKey: string };
type Session = { id: string; cwd: string; path: string };
type Store = { directory: string; dev: number; ino: number };
type State = { state: "pending" | "cancelled" | "expired" | "failed"; error?: string } | { state: "complete"; destinationId: string };
type Attempt = { result: State; expiresAt: number; launchId: string; accepted: boolean; text?: string;
  project?: Project; store?: Store; destination?: Session & { proof: string }; delivered?: boolean; timer?: ReturnType<typeof setTimeout> };
type Edge = { sourceId: string; destinationId: string };

export async function verifyMainCheckout(cwd: string, teamDirectory: string): Promise<Project> {
  try {
    if (!isAbsolute(cwd)) throw new Error();
    const directory = await realpath(cwd);
    const teams = await realpath(teamDirectory).catch(() => teamDirectory);
    const outsideTeams = (path: string) => {
      const rel = relative(teams, path);
      return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
    };
    if (!outsideTeams(directory) || /[\u0000-\u001f\u007f]/.test(directory)) throw new Error();
    // Git environment overrides must not make a worker or unrelated directory look like Main.
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
    const { stdout } = await promisify(execFile)("git", ["-C", directory, "rev-parse", "--path-format=absolute",
      "--show-toplevel", "--absolute-git-dir", "--git-common-dir"], { env, timeout: 3000, maxBuffer: 16_384 });
    const [root, gitDir, common, extra] = stdout.trimEnd().split("\n");
    if (!root || !gitDir || !common || extra !== undefined || ![root, gitDir, common].every(isAbsolute)) throw new Error();
    const [physicalRoot, physicalGit, physicalCommon] = await Promise.all([realpath(root), realpath(gitDir), realpath(common)]);
    if (!outsideTeams(physicalRoot) || physicalGit !== physicalCommon || !outsideTeams(physicalGit)) throw new Error();
    const [checkoutStat, gitStat] = await Promise.all([stat(directory), stat(physicalGit)]);
    if (!checkoutStat.isDirectory() || !gitStat.isDirectory()) throw new Error();
    return { directory, projectKey: hash(JSON.stringify([directory, physicalGit, checkoutStat.dev, checkoutStat.ino, gitStat.dev, gitStat.ino])) };
  } catch { throw new Error(noProject); }
}

/** Inherit the active manager’s store, not a directory selected by the browser.
 * Only flat, discoverable Pi files in that store qualify. Reject a session file
 * pointed outside the store (e.g. an incompatible explicit --session path). */
async function verifySessionStore(sessionDir: unknown, path?: string): Promise<Store> {
  try {
    if (typeof sessionDir !== "string" || !isAbsolute(sessionDir)) throw new Error();
    const directory = await realpath(sessionDir);
    if (/[\u0000-\u001f\u007f]/.test(directory)) throw new Error();
    const info = await stat(directory);
    if (!info.isDirectory()) throw new Error();
    await access(directory, constants.R_OK | constants.W_OK | constants.X_OK);
    if (path !== undefined) {
      if (!isAbsolute(path) || !path.endsWith(".jsonl") || await realpath(dirname(path)) !== directory) throw new Error();
      const physicalPath = await realpath(path);
      if (dirname(physicalPath) !== directory || !physicalPath.endsWith(".jsonl") || !(await stat(physicalPath)).isFile()) throw new Error();
    }
    return { directory, dev: info.dev, ino: info.ino };
  } catch { throw new Error(noStore); }
}
const sameStore = (a: Store, b?: Store) => a.directory === b?.directory && a.dev === b.dev && a.ino === b.ino;

const edgeDirectory = (root: string) => join(root, "attempts");
const locatorDirectory = (root: string) => join(root, "launches");
const locator = (root: string, launchId: string) => join(locatorDirectory(root), `${launchId}.json`);
async function readEdge(path: string): Promise<Edge | undefined> {
  const raw = await readFile(path, "utf8").catch((error) => { if (error.code !== "ENOENT") throw error; });
  if (!raw) return;
  let edge;
  try { edge = JSON.parse(raw); } catch { return; }
  if (typeof edge?.sourceId === "string" && typeof edge.destinationId === "string" && edge.sourceId !== edge.destinationId) return edge;
}
export async function listContinuationEdges(root: string, id: string) {
  const directory = edgeDirectory(root);
  const names = await readdir(directory).catch((error) => { if (error.code === "ENOENT") return []; throw error; });
  const edges = await Promise.all(names.filter((name) => /^[0-9a-f]{64}\.json$/.test(name)).map((name) => readEdge(join(directory, name))));
  return edges.filter((edge): edge is Edge => Boolean(edge && (edge.sourceId === id || edge.destinationId === id)));
}

async function assertEmpty(session: Session) {
  const { parseSessionEntries } = await import("@earendil-works/pi-coding-agent");
  const entries = parseSessionEntries(await readFile(session.path, "utf8"));
  const header = entries[0];
  if (header?.type !== "session" || header.id !== session.id || header.cwd !== session.cwd || header.parentSession ||
      entries.some(({ type }) => type === "message")) throw new Error("The destination is not a reopenable, empty Pi session.");
}

function syncWrite(path: string, data: string) {
  const fd = openSync(path, "wx", 0o600);
  try { writeFileSync(fd, data); fsyncSync(fd); }
  finally { closeSync(fd); }
}

/** Pi lazily flushes only once a conversation starts. Save its own entries, then have
 * the same manager reopen those entries so the first normal send will append. */
export function persistEmptyContinuation(manager: Pick<SessionManager, "getHeader" | "getEntries" | "getCwd" | "getSessionId" | "getSessionFile" | "getSessionDir"> & Partial<Pick<SessionManager, "setSessionFile">>): Session {
  const session = { id: manager.getSessionId(), cwd: manager.getCwd(), path: manager.getSessionFile() };
  const entries = manager.getEntries();
  const header = manager.getHeader();
  // This public SessionManager method is not part of the extension’s readonly
  // type. Check the actual runtime capability before creating anything.
  if (!session.path || !isAbsolute(session.path) || typeof manager.setSessionFile !== "function" || header?.type !== "session" || header.id !== session.id ||
      header.cwd !== session.cwd || header.parentSession || entries.some(({ type }) => type === "message")) {
    throw new Error("Could not save a fresh, empty Pi session for this continuation.");
  }
  const store = manager.getSessionDir();
  if (!isAbsolute(store) || !session.path.endsWith(".jsonl") || realpathSync(dirname(session.path)) !== realpathSync(store)) throw new Error(noStore);
  const tmp = `${session.path}.${secret()}.tmp`;
  try {
    syncWrite(tmp, [header, ...entries].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    // The generated fresh Pi path must never overwrite an existing session.
    linkSync(tmp, session.path);
    manager.setSessionFile(session.path);
    if (manager.getSessionId() !== session.id) throw new Error("The fresh Pi session changed while saving it.");
  } finally { rmSync(tmp, { force: true }); }
  return { ...session, path: session.path };
}

/** One source server arbitrates readiness, expiry, cancel and commit. The disk
 * reservation prevents retried requests from launching again after a restart.
 * Draft text exists only in this server's memory and authenticated responses. */
export function createContinuationSource({ root, current, project, launch, now = Date.now, ttlMs = ttl }: {
  root: string; current: () => { id: string; cwd: string; path?: string; sessionDir: string }; project: () => Promise<Project>;
  launch?: (directory: string, launchId: string, sessionDir: string) => Promise<unknown>; now?: () => number; ttlMs?: number;
}) {
  const sourceId = current().id;
  const attempts = new Map<string, Attempt>();
  const launches = new Map<string, string>();
  const record = (attemptId: string) => join(edgeDirectory(root), `${hash(JSON.stringify([sourceId, attemptId]))}.json`);
  let closed = false;
  const attemptKey = (input: unknown) => {
    if (typeof input !== "string" || !attemptPattern.test(input)) throw new Error("Choose a valid continuation attempt ID.");
    return input;
  };
  const finish = (attempt: Attempt, result: State) => {
    attempt.result = result;
    attempt.text = undefined;
    clearTimeout(attempt.timer);
    void rm(locator(root, attempt.launchId), { force: true }).catch(() => {});
    // Durable successful receipts remain; keep the in-memory error/status briefly for polling.
    setTimeout(() => {
      launches.delete(attempt.launchId);
      for (const [key, value] of attempts) if (value === attempt) attempts.delete(key);
    }, ttl).unref();
    return result;
  };
  const pending = (attempt: Attempt) => {
    if (attempt.result.state !== "pending") return false;
    if (closed || now() >= attempt.expiresAt) {
      finish(attempt, { state: "expired", error: stale });
      return false;
    }
    return true;
  };
  const previous = async (attemptId: string): Promise<State> => {
    const edge = await readEdge(record(attemptId));
    return edge ? { state: "complete", destinationId: edge.destinationId } : { state: "expired", error: stale };
  };
  const sourceSession = () => {
    const { id, cwd, path, sessionDir } = current();
    if (id !== sourceId || !path || !isAbsolute(path)) throw new Error("This source chat is not saved. Open a saved Main chat in Pi to continue it.");
    return { id, cwd, path, sessionDir };
  };
  const launchContext = async (id: unknown) => {
    if (id !== sourceId) throw new Error("Open this chat live in Pi before continuing it.");
    if (!launch) throw new Error("Fresh chat launch is unavailable here. Open Main in macOS Terminal or supported Kitty.");
    const source = sourceSession();
    if (closed || !await stat(source.path).then((s) => s.isFile(), () => false)) {
      throw new Error("This source chat is not saved. Open a saved Main chat in Pi to continue it.");
    }
    const [verified, store] = await Promise.all([project(), verifySessionStore(source.sessionDir, source.path)]);
    return { project: verified, store };
  };
  async function reserve(attemptId: string) {
    await mkdir(edgeDirectory(root), { recursive: true, mode: 0o700 });
    try { syncWrite(record(attemptId), "{}"); }
    catch (error) { if (error.code === "EEXIST") return false; throw error; }
    return true;
  }
  return {
    async context(id: unknown) { return (await launchContext(id)).project; },
    async action(body, origin: string, isCurrent: () => boolean): Promise<State> {
      if (body?.id !== sourceId) throw new Error("Open this chat live in Pi before continuing it.");
      const attemptId = attemptKey(body.attemptId);
      let attempt = attempts.get(attemptId);
      if (body.action === "status" || body.action === "cancel") {
        if (!attempt && body.action === "cancel") {
          const reserved = await reserve(attemptId);
          attempt = attempts.get(attemptId);
          if (!attempt && reserved) return { state: "cancelled" };
        }
        if (!attempt) return previous(attemptId);
        if (pending(attempt) && body.action === "cancel") return finish(attempt, { state: "cancelled" });
        return attempt.result;
      }
      if (body.action !== "start" || typeof body.text !== "string" || !body.text.trim() || Buffer.byteLength(body.text) > HANDOFF_TEXT_LIMIT) {
        throw new Error("Confirm non-empty handoff text (up to 32 KiB).");
      }
      if (attempt) { pending(attempt); return attempt.result; }
      if (!launch || !loopbackPattern.test(origin) || closed || !isCurrent()) throw new Error("Fresh chat launch is unavailable. Reopen the Main chat from Pi.");
      if ([...attempts.values()].some(pending)) throw new Error("A continuation is already waiting for its destination. Finish or cancel it first.");
      const created: Attempt = { result: { state: "pending" }, expiresAt: now() + ttlMs, launchId: secret(), accepted: false, text: body.text };
      attempts.set(attemptId, created);
      created.timer = setTimeout(() => pending(created), ttlMs).unref();
      void (async () => {
        try {
          if (!await reserve(attemptId)) {
            const receipt = await previous(attemptId);
            if (pending(created)) finish(created, receipt);
            return;
          }
          const { project: verified, store } = await launchContext(body.id);
          if (verified.directory !== body.directory || verified.projectKey !== body.projectKey) throw new Error("The Main directory changed. Reopen the confirmation and verify its directory before retrying.");
          await readPiSession(sourceSession());
          const launchDir = locatorDirectory(root);
          await mkdir(launchDir, { recursive: true, mode: 0o700 });
          // A crashed source leaves only an opaque, expiring locator (never draft text).
          for (const name of await readdir(launchDir)) {
            if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
            const path = join(launchDir, name);
            try {
              const { expiresAt } = JSON.parse(await readFile(path, "utf8"));
              if (Number.isFinite(expiresAt) && expiresAt <= Date.now()) await rm(path, { force: true });
            } catch { /* Another attempt may be creating or removing its locator. */ }
          }
          if (!pending(created)) return;
          const { project: rechecked, store: recheckedStore } = await launchContext(body.id);
          if (rechecked.projectKey !== verified.projectKey || rechecked.directory !== verified.directory) throw new Error("The Main directory changed. Verify it again before retrying.");
          if (!sameStore(store, recheckedStore)) throw new Error(noStore);
          if (!pending(created) || !isCurrent()) return;
          created.project = verified;
          created.store = store;
          await writeFile(locator(root, created.launchId), JSON.stringify({ origin, expiresAt: created.expiresAt }), { mode: 0o600, flag: "wx" });
          if (!pending(created) || !isCurrent()) { await rm(locator(root, created.launchId), { force: true }); return; }
          launches.set(created.launchId, attemptId);
          try {
            if (await launch(verified.directory, created.launchId, store.directory) === false) throw new Error();
          } catch {
            throw new Error("Could not confirm the Terminal or Kitty launch. Check launch permissions and Terminal before retrying.");
          }
          if (pending(created)) created.accepted = true;
        } catch (error) {
          if (pending(created)) finish(created, { state: "failed", error: /^(Could not verify the Main|Could not verify the source chat’s session store|This source chat|The Main directory changed|Could not confirm the Terminal)/.test(error?.message)
            ? error.message : "Could not prepare this continuation. Check that Main is saved and Pi's local session storage is writable." });
        }
      })();
      return created.result;
    },
    async bridge(launchId: string, body, isCurrent: () => boolean) {
      const attemptId = launches.get(launchId);
      const attempt = attemptId && attempts.get(attemptId);
      const destination = attempt && attempt.destination;
      if (!attempt || !isCurrent() || typeof body?.proof !== "string" || !secretPattern.test(body.proof)) return undefined;
      if (body.action === "probe") {
        if (!pending(attempt) || destination || body.cwd !== attempt.project?.directory ||
            !sameStore(await verifySessionStore(body.sessionDir), attempt.store)) return undefined;
        return isCurrent() && pending(attempt) && !attempt.destination ? { state: "pending" } : undefined;
      }
      if (body.action === "claim") {
        if (!pending(attempt) || destination || body.cwd !== attempt.project?.directory || typeof body.id !== "string" || !body.id ||
            body.id === sourceId || typeof body.path !== "string" || !isAbsolute(body.path)) return undefined;
        const claimed = { id: body.id, cwd: body.cwd, path: body.path, proof: body.proof };
        if (!sameStore(await verifySessionStore(body.sessionDir, claimed.path), attempt.store)) return undefined;
        await assertEmpty(claimed);
        if (!isCurrent() || !pending(attempt) || attempt.destination) return undefined;
        attempt.destination = claimed;
        return { state: "pending" };
      }
      if (!destination || destination.proof !== body.proof || destination.id !== body.id) return undefined;
      if (!pending(attempt) || !attempt.accepted) return attempt.result;
      const draft = body.action === "draft";
      if (!draft && (body.action !== "ack" || !attempt.delivered)) return undefined;
      // Do not trust the browser to attest that this is a fresh, saved session.
      try {
        const source = sourceSession();
        const [sourceStore, destinationStore] = await Promise.all([
          verifySessionStore(source.sessionDir, source.path), verifySessionStore(attempt.store?.directory, destination.path),
          assertEmpty(destination), draft ? undefined : readPiSession(source),
        ]);
        if (!sameStore(sourceStore, attempt.store) || !sameStore(destinationStore, attempt.store)) throw new Error(noStore);
      }
      catch { if (pending(attempt)) finish(attempt, { state: "failed", error: "The source or empty destination could not be reopened. No link was saved." }); }
      if (!pending(attempt) || !isCurrent()) return attempt.result;
      if (draft) {
        attempt.delivered = true;
        return { state: "draft", text: attempt.text };
      }
      const path = record(attemptId);
      const tmp = `${path}.${secret()}.tmp`;
      try {
        // No await here: cancellation, expiry and duplicate ACKs cannot interleave with the commit.
        syncWrite(tmp, JSON.stringify({ sourceId, destinationId: destination.id } satisfies Edge));
        renameSync(tmp, path);
        return finish(attempt, { state: "complete", destinationId: destination.id });
      } catch {
        return finish(attempt, { state: "failed", error: "The handoff link could not be saved. Check Pi's local session storage before retrying." });
      } finally { try { rmSync(tmp, { force: true }); } catch { /* Temporary file is not a link. */ } }
    },
    close() {
      closed = true;
      for (const attempt of attempts.values()) pending(attempt);
    },
  };
}

/** Destination-only capability. Never include the launch locator or proof in browser data. */
export async function joinContinuation(root: string, launchId: string, cwd: string, sessionDir: string, prepare: () => Session) {
  if (!secretPattern.test(launchId)) throw new Error(stale);
  const { origin, expiresAt } = JSON.parse(await readFile(locator(root, launchId), "utf8").catch(() => "{}"));
  if (!loopbackPattern.test(origin ?? "") || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) throw new Error(stale);
  const proof = secret();
  // Probe the target before making an otherwise lazily-saved empty session persistent.
  const send = async (body) => {
    const response = await fetch(`${origin}/api/continuation/bridge`, {
      method: "POST", headers: { Origin: origin, Authorization: `Bearer ${launchId}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, proof }), signal: AbortSignal.timeout(5000), redirect: "error",
    }).catch(() => undefined);
    if (!response?.ok) throw new Error(stale);
    return response.json();
  };
  // Destination cwd is independently checked again by claim after saving.
  await send({ action: "probe", cwd, sessionDir });
  const session = prepare();
  await send({ action: "claim", ...session, sessionDir });
  return {
    id: session.id,
    async getDraft() { return send({ action: "draft", id: session.id }); },
    async acknowledge() { return send({ action: "ack", id: session.id }); },
  };
}

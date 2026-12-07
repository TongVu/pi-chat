import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { isChatTab } from "./focus-browser.ts";

type Identity = { id: string; cwd: string; name?: string };
type Activity = { status: "working" | "ready" | "error"; tab: string };
type LiveChat = Identity & Partial<Activity>;

/** Same peer/owner/saved precedence for Dashboard and the scoped chat explorer. */
export function dashboardChatStatus(peer?: Partial<Pick<Activity, "status">>, owner?: object, saved = false) {
  return peer ? peer.status ?? "connected" : owner ? "disconnected" : saved ? "saved" : "unavailable";
}
export type TeamStatus = "working" | "blocked" | "review-ready";
const isTeamStatus = (value: unknown): value is TeamStatus => value === "working" || value === "blocked" || value === "review-ready";

function isRunning(pid: number) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

export async function listTeamStatuses(dir: string): Promise<Map<string, TeamStatus>> {
  const statuses = new Map<string, { status: TeamStatus; expiresAt: number }>();
  try {
    for (const filename of await readdir(dir)) {
      if (!/^[a-f0-9-]{36}\.team\.json$/.test(filename)) continue;
      const path = join(dir, filename);
      try {
        const record = JSON.parse(await readFile(path, "utf8"));
        if (typeof record?.id !== "string" || !record.id || !Number.isFinite(record.expiresAt) || !isTeamStatus(record.status)) continue;
        if (!isRunning(record.pid) || record.expiresAt <= Date.now()) {
          await rm(path, { force: true });
          continue;
        }
        if ((statuses.get(record.id)?.expiresAt ?? 0) < record.expiresAt) {
          statuses.set(record.id, { status: record.status, expiresAt: record.expiresAt });
        }
      } catch { /* A Pi process may be refreshing or removing its marker. */ }
    }
  } catch { /* An unavailable registry means no summaries. */ }
  return new Map([...statuses].map(([id, { status }]) => [id, status]));
}

/** Publishes only an enum summary, independently of whether a browser tab is connected. */
export function createTeamPresence(directory: () => string | Promise<string>, identity: () => { id: string }) {
  const filename = `${randomUUID()}.team.json`;
  let marker: string | undefined;
  let directoryPromise: Promise<string> | undefined;
  let write: Promise<void> | undefined;
  let closed = false;
  const getDirectory = () => directoryPromise ??= Promise.resolve().then(directory);
  const remove = async () => {
    if (marker) await rm(marker, { force: true }).catch(() => {});
    marker = undefined;
  };
  return {
    async touch(status: TeamStatus | undefined, ttlMs = 20_000) {
      if (closed) return;
      if (status !== undefined && !isTeamStatus(status)) throw new Error("Invalid Teams status.");
      const previous = write ?? Promise.resolve();
      write = previous.then(async () => {
        if (!status) { await remove(); return; }
        const dir = await getDirectory();
        await mkdir(dir, { recursive: true, mode: 0o700 });
        marker ??= join(dir, filename);
        const tmp = `${marker}.tmp`;
        try {
          await writeFile(tmp, JSON.stringify({ id: identity().id, pid: process.pid, expiresAt: Date.now() + ttlMs, status }), { mode: 0o600 });
          await rename(tmp, marker);
        } catch (error) {
          await rm(tmp, { force: true }).catch(() => {});
          throw error;
        }
      }).catch(() => { /* Presence cannot interrupt the Pi session. */ });
      return write;
    },
    async close() {
      closed = true;
      const previous = write ?? Promise.resolve();
      write = previous.then(remove).catch(() => {});
      await write;
    },
  };
}

export async function listLiveChats(dir: string): Promise<LiveChat[]> {
  const sessions = new Map<string, LiveChat & { expiresAt: number }>();
  try {
    for (const filename of await readdir(dir)) {
      if (!/^[a-f0-9-]{36}\.json$/.test(filename)) continue;
      const path = join(dir, filename);
      try {
        const record = JSON.parse(await readFile(path, "utf8"));
        if (typeof record?.id !== "string" || typeof record.cwd !== "string" || !Number.isFinite(record.expiresAt)) continue;
        if (!isRunning(record.pid)) {
          // A stopped process cannot refresh this uniquely named marker.
          await rm(path, { force: true });
          continue;
        }
        if (record.expiresAt <= Date.now() || (sessions.get(record.id)?.expiresAt ?? 0) >= record.expiresAt) continue;
        const { id, cwd, expiresAt } = record;
        const name = typeof record.name === "string" ? record.name : undefined;
        const status = ["working", "ready", "error"].includes(record.status) ? record.status : undefined;
        const tab = isChatTab(record.tab) ? record.tab : undefined;
        sessions.set(id, { id, cwd, name, status, tab, expiresAt });
      } catch { /* Another chat may have closed while we were reading. */ }
    }
  } catch { /* A missing or inaccessible registry means no peers. */ }
  return [...sessions.values()].map(({ expiresAt, ...session }) => session).sort((a, b) => a.id.localeCompare(b.id));
}

/** Best-effort discovery. The tab locator is not a chat access token. */
export function createChatPresence(directory: () => string | Promise<string>, identity: () => Identity) {
  const filename = `${randomUUID()}.json`;
  let directoryPromise: Promise<string> | undefined;
  const getDirectory = () => directoryPromise ??= Promise.resolve().then(directory);
  let marker: string | undefined;
  let writes = Promise.resolve();
  let lastActivity = "";
  let closed = false;
  const enqueue = (operation: () => Promise<void>) => {
    const next = writes.then(operation, operation).catch(() => { /* Presence failures must not interrupt chat. */ });
    writes = next;
    return next;
  };
  const remove = async () => {
    if (marker) await rm(marker, { force: true }).catch(() => {});
    lastActivity = "";
  };
  return {
    async touch(expiresAt: number, activity?: Activity) {
      if (closed) return;
      const record = { ...identity(), ...activity, pid: process.pid, expiresAt };
      const key = JSON.stringify(record);
      return enqueue(async () => {
        if (closed || key === lastActivity) return;
        const dir = await getDirectory();
        await mkdir(dir, { recursive: true, mode: 0o700 });
        marker = join(dir, filename);
        const tmp = `${marker}.tmp`;
        try {
          await writeFile(tmp, key, { mode: 0o600 });
          await rename(tmp, marker);
          lastActivity = key;
        } catch (error) {
          await rm(tmp, { force: true }).catch(() => {});
          throw error;
        }
      });
    },
    disconnect() {
      if (closed) return;
      return enqueue(remove);
    },
    async list(): Promise<Identity[]> {
      const ownId = identity().id;
      const chats = await getDirectory().then(listLiveChats).catch(() => []);
      return chats.filter(({ id }) => id !== ownId).map(({ id, cwd, name }) => ({ id, cwd, name }));
    },
    async close() {
      closed = true;
      await enqueue(remove);
    },
  };
}

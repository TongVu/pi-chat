import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

const maxBytes = 128 * 1024;
const maxLineEvidence = 32_768;
const maxEditEvidence = 8192;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const normalize = (text: string) => text.replaceAll("\r\n", "\n").split("\n").map((line) => line.trimEnd()).filter((line) => line.trim()).join("\n");

export function workspaceEvidencePath(root: string, input: string) {
  if (!input || input.length > 4096) return;
  const key = relative(root, resolve(root, input));
  if (!key || key === ".." || key.startsWith(`..${sep}`) || isAbsolute(key)) return;
  if (!key.split(sep).some((part) => part.toLowerCase() === ".git")) return key;
}

function workspaceFile(root: string, input: string) {
  const key = workspaceEvidencePath(root, input);
  if (!key) return;
  const parts = key.split(sep);
  let path = root;
  try {
    for (const [i, part] of parts.entries()) {
      path = resolve(path, part);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat) return { key, text: undefined };
      if (i < parts.length - 1 ? !stat.isDirectory() : !stat.isFile()) return;
    }
    // Snapshot at the event boundary; an asynchronous read could instead observe a
    // later tool. Never follow links, block on a special file, or load an unbounded file.
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > maxBytes) return;
      const buffer = Buffer.alloc(stat.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const count = readSync(fd, buffer, length, buffer.length - length, length);
        if (!count) break;
        length += count;
      }
      if (length !== stat.size) return;
      const text = buffer.subarray(0, length).toString("utf8");
      if (!text.includes("\0") && !text.includes("\uFFFD")) return { key, text };
    } finally { closeSync(fd); }
  } catch { /* Unobservable evidence never renews the clock. */ }
}

export const workspaceMutation = (name: string) => name === "team_edit" || name === "team_write";
export function createWorkerProgress() {
  const seenLines = new Set<string>(), seenEdits = new Set<string>();
  function add(kind: "line" | "edit", path: string, content: string) {
    const seen = kind === "line" ? seenLines : seenEdits;
    // Saturation fails closed; evicting entries would make old results useful again.
    if (seen.size >= (kind === "line" ? maxLineEvidence : maxEditEvidence)) return false;
    const key = digest(JSON.stringify([path, content]));
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }
  function beforeWrite(root: string, path: string) {
    const observed = workspaceFile(root, path);
    if (!observed) return;
    const content = observed.text === undefined ? "" : normalize(observed.text);
    add("edit", observed.key, content);
    return { key: observed.key, content: digest(content) };
  }
  return {
    beforeWrite,
    wrote(root: string, path: string, before: ReturnType<typeof beforeWrite>) {
      if (!before) return false;
      const after = workspaceFile(root, path);
      if (!after || after.key !== before.key || after.text === undefined) return false;
      const content = normalize(after.text);
      return digest(content) !== before.content && add("edit", after.key, content);
    },
    read(root: string, path: string, offset: unknown, limit: unknown, result: string) {
      if ((offset !== undefined && (!Number.isSafeInteger(offset) || Number(offset) < 1)) ||
          (limit !== undefined && (!Number.isSafeInteger(limit) || Number(limit) < 1))) return false;
      const file = workspaceFile(root, path);
      if (file?.text === undefined) return false;
      const lines = file.text.split("\n");
      const start = Number(offset ?? 1) - 1;
      const returned = result.split("\n");
      let novel = false;
      for (let i = 0; i < Math.min(returned.length, lines.length - start, Number(limit ?? Infinity)); i++) {
        // Accept only a corroborated prefix, not truncation notes or partial lines.
        const line = lines[start + i].trimEnd();
        if (returned[i].trimEnd() !== line) break;
        if (line.trim() && add("line", file.key, line.trim())) novel = true;
      }
      return novel;
    },
    grep(root: string, path: string, result: string) {
      const base = resolve(root, path || ".");
      const baseFile = workspaceFile(root, base)?.text !== undefined;
      const cache = new Map<string, { key: string; lines: string[] } | undefined>();
      let novel = false;
      for (const line of result.split("\n").slice(0, 200)) {
        const match = /^(.+?):(\d+): (.+)$/.exec(line);
        if (!match) continue;
        const target = resolve(baseFile ? resolve(base, "..") : base, match[1]);
        if (!cache.has(target)) {
          if (cache.size >= 16) continue;
          const file = workspaceFile(root, target);
          cache.set(target, file?.text === undefined ? undefined : { key: file.key, lines: file.text.split("\n") });
        }
        const file = cache.get(target);
        const text = file?.lines[Number(match[2]) - 1]?.trim();
        if (file && text && text === match[3].trim() && add("line", file.key, text)) novel = true;
      }
      return novel;
    },
  };
}

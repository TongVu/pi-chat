import { execFile } from "node:child_process";
import { stat, realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { isAbsolute } from "node:path";

const MAX_FILE = 96 * 1024;
const MAX_RESULTS = 40;
const MAX_BYTES = 512 * 1024;
const MAX_CALLS = 48;
const MAX_OUTPUT = MAX_RESULTS * 4096 + 1;
const PRIVATE_COMPONENT = /^(?:\.git|\.ssh|\.gnupg|\.aws|\.azure|\.config|\.npm|\.pki|\.pi)$/i;
const PRIVATE_FILE = /^(?:\.env.*|.*credentials?.*|.*secrets?.*|id_(?:rsa|ed25519)|.*\.(?:pem|key|p12)|\.netrc|\.npmrc|\.pypirc)$/i;
let activeReaders = 0;
const readerPath = fileURLToPath(new URL(`./native/helper-files-reader-${process.platform}`, import.meta.url));

function validatePath(input: string, allowRoot = false) {
  if (allowRoot && input === ".") return ".";
  if (typeof input !== "string" || !input || input.includes("\0") || input.includes("\\") || isAbsolute(input)) throw new Error("Use a relative project path.");
  const parts = input.split("/");
  if (parts.some(part => !part || part === "." || part === "..")) throw new Error("Path is outside the project or is not normalized.");
  if (parts.some(part => PRIVATE_COMPONENT.test(part)) || PRIVATE_FILE.test(parts.at(-1)!)) throw new Error("This path is excluded from helper access.");
  return input;
}
function invoke(root: string, identity: { dev: bigint; ino: bigint }, action: "read" | "list", path: string, signal?: AbortSignal): Promise<Buffer> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("Helper cancelled."));
  if (activeReaders >= 4) return Promise.reject(new Error("Helper file access is busy; retry after a current read finishes."));
  activeReaders++;
  const limit = action === "read" ? MAX_FILE + 1 : MAX_OUTPUT;
  return new Promise((resolve, reject) => {
    execFile(readerPath, [root, String(identity.dev), String(identity.ino), action, path], {
      cwd: "/", env: {}, encoding: "buffer", maxBuffer: limit, timeout: 4000, killSignal: "SIGKILL", signal,
    }, (error, output) => {
      activeReaders--;
      if (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const status = typeof code === "number" ? code : (error as any).status;
        if (signal?.aborted) reject(signal.reason ?? new Error("Helper cancelled."));
        else if (code === "ENOENT") reject(new Error("The secure helper reader is not installed. Build it with `npm run build:helper-reader`; helper file access is disabled until then."));
        else if (code === "ENOSYS" || code === "ENOTSUP" || code === "EOPNOTSUPP" || status === 4) reject(new Error("This platform lacks the required kernel-enforced rooted file access; helper file access is disabled."));
        else reject(new Error(status === 3 ? "Helper file exceeds the 96 KiB per-file limit." : "Secure rooted helper file access failed closed."));
        return;
      }
      resolve(Buffer.from(output));
    });
  });
}

export async function createHelperFileTools(cwd: string, { signal, isCurrent = () => true, reader } = {}) {
  if (!reader && process.platform !== "darwin" && process.platform !== "linux") throw new Error("Secure helper file access is supported only on macOS and Linux.");
  const root = await realpath(cwd);
  const rootStat = await stat(root, { bigint: true });
  if (!rootStat.isDirectory()) throw new Error("The active project root is unavailable to helpers.");
  const identity = { dev: rootStat.dev, ino: rootStat.ino };
  let calls = 0;
  let reservedBytes = 0;
  const check = () => {
    if (signal?.aborted) throw signal.reason ?? new Error("Helper cancelled.");
    if (!isCurrent()) throw new Error("Helper request is no longer current.");
    if (++calls > MAX_CALLS) throw new Error("Helper file-access call limit exceeded.");
  };
  const read = async (rawPath: string) => {
    check();
    const path = validatePath(rawPath);
    if (reservedBytes + MAX_FILE > MAX_BYTES) throw new Error("Helper cumulative file-read budget exceeded.");
    // Reserve synchronously before awaiting the subprocess so parallel calls cannot overspend.
    reservedBytes += MAX_FILE;
    try {
      const bytes = await (reader ? reader(root, identity, "read", path, signal) : invoke(root, identity, "read", path, signal));
      if (bytes.length > MAX_FILE) throw new Error("Helper file exceeds the 96 KiB per-file limit.");
      if (!isCurrent() || signal?.aborted) throw new Error("Helper request ended during file access.");
      reservedBytes += bytes.length - MAX_FILE;
      return { path, text: bytes.toString("utf8").slice(0, MAX_FILE) };
    } catch (error) {
      reservedBytes -= MAX_FILE;
      throw error;
    }
  };
  const list = async (rawPath = ".") => {
    check();
    const path = validatePath(rawPath, true);
    const data = await (reader ? reader(root, identity, "list", path, signal) : invoke(root, identity, "list", path, signal));
    if (!isCurrent() || signal?.aborted) throw new Error("Helper request ended during file enumeration.");
    const entries = data.toString("binary").split("\0").filter(Boolean).map((binary) => Buffer.from(binary, "binary"));
    if (entries.length > MAX_RESULTS) throw new Error("Secure file enumeration returned invalid data.");
    const values = entries.map((entry) => {
      const value = entry.toString("utf8");
      if (!Buffer.from(value, "utf8").equals(entry)) throw new Error("Secure file enumeration returned a non-UTF-8 path.");
      return value;
    });
    return values.filter(value => {
      try { validatePath(value); return true; } catch { return false; }
    }).slice(0, MAX_RESULTS);
  };
  const search = async (query: string, path = ".") => {
    if (typeof query !== "string" || !query || query.length > 200) throw new Error("Search text must be 1–200 characters.");
    const files = await list(path);
    const results: { path: string; line: number; text: string }[] = [];
    for (const file of files) {
      if (results.length >= MAX_RESULTS) break;
      try {
        const data = await read(file);
        const lines = data.text.split(/\r?\n/);
        for (let index = 0; index < lines.length && results.length < MAX_RESULTS; index++) {
          if (lines[index].includes(query)) results.push({ path: file, line: index + 1, text: lines[index].slice(0, 400) });
        }
      } catch (error) {
        if (signal?.aborted || !isCurrent()) throw error;
        // Binary, oversized, and inaccessible source files fail closed individually.
      }
    }
    return results;
  };
  return { read, list, search };
}

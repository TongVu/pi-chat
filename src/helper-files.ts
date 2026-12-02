import { execFile } from "node:child_process";
import { stat, realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { isAbsolute } from "node:path";

const MAX_FILE = 96 * 1024;
const MAX_DIRECT_READS = 48, MAX_DIRECT_BYTES = 512 * 1024, MAX_DIRECT_ATTEMPTS = 64;
const MAX_DISCOVERY = 8, MAX_SCAN_FILES = 24, MAX_SEARCH_BYTES = 1024 * 1024, MAX_JOB_SCAN_BYTES = 4 * 1024 * 1024;
const MAX_RESULTS = 40, MAX_OUTPUT = MAX_RESULTS * 4096 + 16;
const LIST_MAGIC = Buffer.from([0x50, 0x49, 0x46, 0x4c, 0x01]); // PIFL, v1
const READ_MAGIC = Buffer.from([0x50, 0x49, 0x46, 0x52, 0x01]); // PIFR, v1
const PROTOCOL_ARG = "pi-chat-helper-v1";
const MAX_DENIALS = 64;
const PRIVATE_COMPONENT = /^(?:\.git|\.ssh|\.gnupg|\.aws|\.azure|\.config|\.npm|\.pki|\.pi)$/i;
const nativePrivate = (part: string) => PRIVATE_COMPONENT.test(part) || /^\.env/i.test(part) || /\.(?:pem|key|p12)$/i.test(part) || /^(?:id_rsa|id_ed25519)$/i.test(part) || /secret|credential/i.test(part) || /^(?:\.netrc|\.npmrc|\.pypirc)$/i.test(part);
const errorWith = (code: string, message: string) => Object.assign(new Error(message), { code });
let activeReaders = 0;
const readerPath = fileURLToPath(new URL(`./native/helper-files-reader-${process.platform}`, import.meta.url));

function validatePath(input: string, allowRoot = false) {
  if (allowRoot && input === ".") return ".";
  if (typeof input !== "string" || !input || input.includes("\0") || input.includes("\\") || isAbsolute(input) || /^[A-Za-z]:\//.test(input) || input.startsWith("~")) throw new Error("Use a normalized relative project path (no absolute paths, ~, or backslashes).");
  if (Buffer.byteLength(input, "utf8") >= 4096) throw new Error("Project path exceeds the secure reader path limit.");
  const parts = input.split("/");
  if (parts.some(part => !part || part === "." || part === "..")) throw new Error("Path is outside the project or is not normalized. Narrow to a relative project subtree.");
  if (parts.some(nativePrivate)) throw new Error("This path is excluded from helper access.");
  return input;
}
function invoke(root: string, identity: { dev: bigint; ino: bigint }, action: "read" | "list", path: string, signal?: AbortSignal, timeout = 4000, execFileAdapter = execFile): Promise<Buffer> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("Helper cancelled."));
  const timeoutMs = Math.floor(timeout);
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1) return Promise.reject(errorWith("HELPER_TIMEOUT", "Trusted reader deadline expired before child admission."));
  const limit = action === "read" ? MAX_FILE + READ_MAGIC.length : MAX_OUTPUT;
  return new Promise((resolve, reject) => {
    let callbackOutcome: { error: NodeJS.ErrnoException | null; output: Buffer | string } | undefined;
    let childClosed = false, settled = false;
    const settleAfterClose = () => {
      if (settled || !childClosed || !callbackOutcome) return;
      settled = true;
      const { error, output } = callbackOutcome;
      if (signal?.aborted) { reject(signal.reason ?? new Error("Helper cancelled.")); return; }
      if (error) {
        const code = error.code;
        const status = typeof code === "number" ? code : (error as any).status;
        if (code === "ENOENT") reject(errorWith("HELPER_SETUP", "Secure helper reader is missing. Rebuild it with `npm run build:helper-reader`."));
        else if (code === "ENOSYS" || code === "ENOTSUP" || code === "EOPNOTSUPP" || status === 4) reject(errorWith("HELPER_SETUP", "This platform lacks required kernel-enforced rooted file access; helper access is disabled."));
        else if (status === 5 || status === 6) reject(errorWith("HELPER_SYSTEMIC", status === 5 ? "Trusted rooted-reader containment or revalidation failed closed." : "Trusted rooted-reader I/O failed closed."));
        else if (status === 2) reject(errorWith("HELPER_PROTOCOL", "Secure reader invocation is incompatible or the binary is stale. Rebuild with `npm run build:helper-reader`."));
        else if (status === 3) reject(errorWith("HELPER_OVERSIZE", "Helper file exceeds the 96 KiB per-file limit."));
        else if (status === 7) reject(errorWith("HELPER_DENIED", "Trusted rooted reader denied this path or requested scope."));
        else if ((error as any).killed || code === "ETIMEDOUT") reject(errorWith("HELPER_TIMEOUT", "Trusted reader timed out; narrow the scope or read a known file."));
        else reject(errorWith("HELPER_SYSTEMIC", "Secure rooted helper file access failed closed."));
        return;
      }
      const bytes = Buffer.from(output);
      const magic = action === "read" ? READ_MAGIC : LIST_MAGIC;
      if (bytes.length < magic.length || !bytes.subarray(0, magic.length).equals(magic)) {
        reject(errorWith("HELPER_PROTOCOL", "Secure reader protocol mismatch or stale binary. Rebuild with `npm run build:helper-reader`."));
        return;
      }
      resolve(action === "read" ? bytes.subarray(READ_MAGIC.length) : bytes);
    };
    const child = execFileAdapter(readerPath, [root, String(identity.dev), String(identity.ino), PROTOCOL_ARG, action, path], {
      cwd: "/", env: {}, encoding: "buffer", maxBuffer: limit, timeout: timeoutMs, killSignal: "SIGKILL", signal,
    }, (error, output) => {
      callbackOutcome = { error, output };
      settleAfterClose();
    });
    child.once("close", () => { childClosed = true; settleAfterClose(); });
  });
}

export async function createHelperFileTools(cwd: string, { signal, isCurrent = () => true, reader, nativeExecFile, discoveryTimeoutMs = 4000, monotonicNow = () => performance.now() } = {}) {
  if (!reader && !nativeExecFile && process.platform !== "darwin" && process.platform !== "linux") throw new Error("Secure helper file access is supported only on macOS and Linux.");
  const root = await realpath(cwd);
  const rootStat = await stat(root, { bigint: true });
  if (!rootStat.isDirectory()) throw new Error("The active project root is unavailable to helpers.");
  const identity = { dev: rootStat.dev, ino: rootStat.ino };
  if (!Number.isFinite(discoveryTimeoutMs) || discoveryTimeoutMs <= 0) throw new Error("Discovery timeout must be a positive finite duration.");
  let directReads = 0, directBytes = 0, directAttempts = 0, jobScanBytes = 0, discoveryOps = 0;
  let directActive = false, discoveryActive = false;
  const deniedPaths = new Set<string>();
  const current = () => { if (signal?.aborted) throw signal.reason ?? new Error("Helper cancelled."); if (!isCurrent()) throw new Error("Helper request is no longer current."); };
  const callReader = (action: "read" | "list", path: string, timeout = 4000) => {
    if (activeReaders >= 4) return Promise.reject(errorWith("HELPER_BUSY", "Helper file access is busy; retry after a current operation finishes."));
    activeReaders++;
    try {
      const operation = reader ? reader(root, identity, action, path, signal, timeout) : invoke(root, identity, action, path, signal, timeout, nativeExecFile);
      // The injected reader settles only when its underlying operation ends; execFile settles after child close.
      return Promise.resolve(operation).finally(() => { activeReaders--; });
    } catch (error) { activeReaders--; return Promise.reject(error); }
  };
  const read = async (rawPath: string) => {
    const path = validatePath(rawPath); current();
    if (deniedPaths.has(path)) throw errorWith("HELPER_DENIED", "Trusted reader previously denied this path; no content was exposed.");
    if (directActive) throw errorWith("HELPER_BUSY", "A direct helper read is already active; retry after it finishes.");
    if (directReads >= MAX_DIRECT_READS || directBytes + MAX_FILE > MAX_DIRECT_BYTES) throw new Error("Direct-read budget exhausted (48 successful reads / 512 KiB with 96 KiB pre-I/O reservation); read fewer or smaller known files.");
    if (directAttempts >= MAX_DIRECT_ATTEMPTS) throw new Error("Trusted-reader attempt ceiling exhausted (64); stop retrying and narrow to verified paths.");
    directActive = true; directAttempts++; directBytes += MAX_FILE;
    let reservation = MAX_FILE;
    try {
      let bytes: Buffer;
      try { bytes = await callReader("read", path); }
      catch (error) {
        const code = (error as any)?.code;
        if (code === "HELPER_BUSY") { directAttempts--; directBytes -= reservation; reservation = 0; }
        else if (code === "HELPER_DENIED") {
          directBytes -= reservation; reservation = 0;
          if (deniedPaths.size < MAX_DENIALS) deniedPaths.add(path);
        }
        else if (code === "HELPER_OVERSIZE" || code === "HELPER_SETUP") { directBytes -= reservation; reservation = 0; }
        // Unknown/systemic failure retains the full reservation: the child may have transferred bytes.
        throw error;
      }
      current();
      if (bytes.length > MAX_FILE) { directBytes -= reservation; reservation = 0; throw errorWith("HELPER_OVERSIZE", "Helper file exceeds the 96 KiB per-file limit."); }
      directBytes -= reservation - bytes.length; reservation = 0;
      directReads++;
      return { path, text: bytes.toString("utf8") };
    } finally { directActive = false; }
  };
  const beginDiscovery = () => {
    current();
    if (discoveryActive) throw errorWith("HELPER_BUSY", "A helper discovery operation is already active; retry after it finishes.");
    if (discoveryOps >= MAX_DISCOVERY) throw new Error("Discovery budget exhausted (8 list/search operations); use a narrower relative subtree or read a known file directly.");
    discoveryOps++; discoveryActive = true;
    return monotonicNow() + discoveryTimeoutMs;
  };
  const enumeration = async (path: string, deadline: number) => {
    const remaining = deadline - monotonicNow();
    if (remaining <= 0) throw errorWith("HELPER_TIMEOUT", "Discovery deadline reached; narrow to a relative subtree or read a known file directly.");
    let data: Buffer;
    try { data = await callReader("list", path, remaining); }
    catch (error) {
      current();
      if ((error as any)?.code === "HELPER_BUSY") throw error;
      throw errorWith((error as any)?.code ?? "HELPER_SCOPE", `Requested scope is inaccessible or secure enumeration failed closed: ${String((error as Error)?.message ?? "reader error")}`);
    }
    current();
    if (monotonicNow() >= deadline) throw errorWith("HELPER_TIMEOUT", "Discovery deadline reached; narrow to a relative subtree or read a known file directly.");
    if (data.length < LIST_MAGIC.length + 1 || !data.subarray(0, LIST_MAGIC.length).equals(LIST_MAGIC)) throw errorWith("HELPER_PROTOCOL", "Secure reader protocol mismatch or stale binary. Rebuild with `npm run build:helper-reader`.");
    const marker = data[LIST_MAGIC.length], limited = marker === 76;
    if (marker !== 67 && marker !== 76) throw errorWith("HELPER_PROTOCOL", "Secure enumeration returned an invalid coverage status.");
    const entries = data.subarray(LIST_MAGIC.length + 1).toString("binary").split("\0").filter(Boolean);
    if (entries.length > MAX_RESULTS) throw errorWith("HELPER_PROTOCOL", "Secure file enumeration returned invalid data.");
    const paths = entries.map(binary => {
      const entry = Buffer.from(binary, "binary"), value = entry.toString("utf8");
      if (!Buffer.from(value, "utf8").equals(entry)) throw errorWith("HELPER_PROTOCOL", "Secure enumeration returned a non-UTF-8 path.");
      return value;
    }).filter(value => { try { validatePath(value); return true; } catch { return false; } });
    return { paths, limited };
  };
  const list = async (rawPath = ".") => {
    const path = validatePath(rawPath, true), deadline = beginDiscovery();
    try {
      const found = await enumeration(path, deadline);
      return { paths: found.paths, complete: !found.limited, reason: found.limited ? "enumeration-limit" : undefined,
        guidance: found.limited ? "Narrow to a relative project subtree; list is path discovery, not file-content search." : undefined };
    } catch (error) {
      if ((error as any)?.code === "HELPER_BUSY") discoveryOps--;
      if ((error as any)?.code === "HELPER_TIMEOUT") return { paths: [], complete: false, reason: "deadline", guidance: "Narrow to a relative project subtree or read a known file directly." };
      throw error;
    } finally { discoveryActive = false; }
  };
  const search = async (query: string, rawPath = ".") => {
    const path = validatePath(rawPath, true);
    if (typeof query !== "string" || !query || query.length > 200) throw new Error("Search text must be 1–200 literal characters.");
    current();
    if (jobScanBytes + MAX_FILE > MAX_JOB_SCAN_BYTES) return { matches: [], complete: false, reason: "scan-byte-limit", scanned: 0,
      guidance: "The per-job scan byte allowance is exhausted; use a narrower relative subtree or read a known file directly." };
    const deadline = beginDiscovery(), matches: { path: string; line: number; text: string }[] = [];
    let reason: string | undefined, complete = true, scannedBytes = 0, candidates = 0, enumerationLimited = false;
    try {
      const found = await enumeration(path, deadline);
      enumerationLimited = found.limited;
      if (found.limited) { complete = false; reason = "enumeration-limit"; }
      for (const file of found.paths) {
        if (deniedPaths.has(file)) { complete = false; reason = "inaccessible-file"; continue; }
        if (candidates >= MAX_SCAN_FILES) { complete = false; reason = "candidate-limit"; break; }
        const remaining = deadline - monotonicNow();
        if (remaining <= 0) { complete = false; reason = "deadline"; break; }
        if (scannedBytes + MAX_FILE > MAX_SEARCH_BYTES || jobScanBytes + MAX_FILE > MAX_JOB_SCAN_BYTES) { complete = false; reason = "scan-byte-limit"; break; }
        candidates++;
        scannedBytes += MAX_FILE; jobScanBytes += MAX_FILE; // reserve worst-case output before I/O
        try {
          const bytes: Buffer = await callReader("read", file, remaining);
          current();
          if (monotonicNow() >= deadline) { reason = "deadline"; complete = false; break; }
          if (bytes.length > MAX_FILE) { reason = "oversize-file"; complete = false; break; }
          scannedBytes -= MAX_FILE - bytes.length; jobScanBytes -= MAX_FILE - bytes.length;
          const lines = bytes.toString("utf8").split(/\r?\n/);
          for (let index = 0; index < lines.length && matches.length < MAX_RESULTS; index++) if (lines[index].includes(query)) matches.push({ path: file, line: index + 1, text: lines[index].slice(0, 400) });
        } catch (error) {
          if (signal?.aborted || !isCurrent()) throw error;
          const code = (error as any)?.code;
          if (code === "HELPER_BUSY" || code === "HELPER_DENIED" || code === "HELPER_OVERSIZE" || code === "HELPER_SETUP") {
            scannedBytes -= MAX_FILE; jobScanBytes -= MAX_FILE;
          }
          complete = false;
          if (code === "HELPER_BUSY") { candidates--; reason = "busy"; break; }
          if (code === "HELPER_DENIED") {
            if (deniedPaths.size < MAX_DENIALS) deniedPaths.add(file);
            reason = "inaccessible-file"; continue;
          }
          if (code === "HELPER_OVERSIZE") reason = "oversize-file";
          else if (code === "HELPER_TIMEOUT") reason = "deadline";
          else reason = "reader-failure"; // Unknown/systemic failures stop child creation.
          break; // systemic failures retain their full reservation in case bytes were transferred
        }
        if (matches.length >= MAX_RESULTS) { complete = false; reason = "match-limit"; break; }
      }
      if (enumerationLimited && reason && reason !== "enumeration-limit") complete = false;
      return { matches, complete, reason, scanned: candidates, ...(enumerationLimited ? { enumerationLimited: true } : {}),
        guidance: complete ? undefined : "Narrow the search to a relative project subtree or read a known file directly. Results are literal-content matches only; filenames are not searched." };
    } catch (error) {
      const code = (error as any)?.code;
      if (code === "HELPER_BUSY" && candidates === 0) discoveryOps--;
      if (code === "HELPER_TIMEOUT") return { matches, complete: false, reason: "deadline", scanned: candidates, guidance: "Narrow the search to a relative project subtree or read a known file directly." };
      throw error;
    } finally { discoveryActive = false; }
  };
  return { read, list, search };
}

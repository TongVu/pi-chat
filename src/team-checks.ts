import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const host = fileURLToPath(new URL("../", import.meta.url));
const registry = [
  { id: "helper-luna-high", observe: "Exercise the registered helper extension with offline provider transport and real SDK session creation.",
    expected: "The SDK uses openai/gpt-6-luna/high and returns the fixture finding.", file: "extension.test.mjs",
    name: "registered helper tool binds the accepted user entry and launches the exact Luna/High profile" },
  { id: "helper-stop", observe: "POST authenticated Helper Stop after one sibling completes and the other is pending.",
    expected: "The completed finding survives, the pending sibling stops, and its late finding is ignored.", file: "helpers.test.mjs",
    name: "authenticated helpers API settings do not launch jobs; Stop preserves an already completed sibling" },
] as const;

export const registeredAcceptanceChecks = registry.map(({ id, observe, expected }) => ({ id, observe, expected }));
export function registeredTeamCheck(check: { id: string; observe: string; expected: string }) {
  return registry.find(({ id, observe, expected }) => check.id === id && check.observe === observe && check.expected === expected);
}

const escapePattern = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export function observedTeamTest(stdout: string, exitCode: unknown, name: string) {
  const testRows = stdout.split(/\r?\n/).filter((line) => /^(?:not )?ok \d+ - /.test(line))
    .filter((line) => !/ # SKIP(?: |$)/.test(line));
  const totals = [...stdout.matchAll(/^# (pass|fail|cancelled|todo) (\d+)\r?$/gm)];
  const count = (key: string) => { const rows = totals.filter(([, field]) => key === field); return rows.length === 1 ? Number(rows[0][2]) : -1; };
  if (testRows.length !== 1 || count("cancelled") !== 0 || count("todo") !== 0) return "not run";
  const pattern = escapePattern(name);
  if (exitCode === 0 && count("pass") === 1 && count("fail") === 0 && new RegExp(`^ok \\d+ - ${pattern}$`).test(testRows[0])) return "pass";
  if (exitCode === 1 && count("pass") === 0 && count("fail") === 1 && new RegExp(`^not ok \\d+ - ${pattern}$`).test(testRows[0])) return "fail";
  return "not run";
}

type Check = { id: string; observe: string; expected: string };
export type TeamTestSelection = { id: string; file: string; name: string };
function nodeTestPlan(check: Check, cwd: string, file: string, name: string, registered: boolean) {
  const args = ["--import", join(host, "src", "team-check-loader.mjs"), "--test", "--test-timeout=30000", "--test-reporter=tap", `--test-name-pattern=^${escapePattern(name)}$`, file];
  return Object.freeze({ check: Object.freeze({ ...check }), cwd, file, name, registered, executable: process.execPath, args: Object.freeze(args) });
}
export async function prepareTeamTest(check: Check, cwd: string, selection?: TeamTestSelection, options: { allowMissing?: boolean } = {}) {
  const fixed = registeredTeamCheck(check);
  if (fixed) {
    if (selection) throw new Error(`Cannot replace the registered runner for ${check.id}.`);
    const manifest = await readFile(join(cwd, "package.json"), "utf8").then(JSON.parse).catch(() => undefined);
    if (manifest?.name !== "pi-chat") return;
    return nodeTestPlan(check, cwd, join(host, "test", fixed.file), fixed.name, true);
  }
  if (!selection) return;
  const { file, name } = selection;
  // Only a concrete worktree test file and an exact top-level name. No globs, flags,
  // arbitrary executable, symlink aliases, additional args or shell interpretation.
  if (typeof file !== "string" || file.length > 240 || !/^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.test\.mjs$/.test(file) ||
      typeof name !== "string" || !name.trim() || name.trim() !== name || name.length > 180 || /[\p{C}\p{Zl}\p{Zp}]/u.test(name)) {
    throw new Error("Select a relative .test.mjs file and one exact, printable Node test name.");
  }
  const root = await realpath(cwd).catch((error) => options.allowMissing && error.code === "ENOENT" ? cwd : Promise.reject(error));
  const path = join(root, file);
  // Existing components must be ordinary directories/files, never symlink aliases.
  const absolute = resolve(path);
  if (!absolute.startsWith(`${resolve(root)}${sep}`)) throw new Error("The selected test path must stay inside the candidate.");
  let component = resolve(root);
  let missing = false;
  for (const part of file.split("/")) {
    component = join(component, part);
    const stat = await lstat(component).catch((error) => { if (error.code === "ENOENT") return undefined; throw error; });
    if (!stat) { missing = true; break; }
    if (stat.isSymbolicLink() || (component !== path && !stat.isDirectory())) throw new Error("The selected test path cannot contain symlinks or non-directory parents.");
  }
  if (missing) {
    if (options.allowMissing) return nodeTestPlan(check, cwd, path, name, false);
    return;
  }
  const target = await lstat(path).catch((error) => { if (error.code === "ENOENT") return undefined; throw error; });
  // Planning permits a genuinely absent future test file, never an existing directory,
  // symlink, socket, or other non-file with a test-looking name.
  if (!target?.isFile() || target.isSymbolicLink()) return;
  if (await realpath(path).catch(() => undefined) !== path) return;
  return nodeTestPlan(check, cwd, path, name, false);
}

// Validate an agreed selection at planning time without requiring candidate test files
// to exist before implementers have had a chance to create them.
export async function validatePlannedTeamTest(check: Check, cwd: string, selection?: TeamTestSelection) {
  return prepareTeamTest(check, cwd, selection, { allowMissing: true });
}

// Require a concrete, reviewable mismatch in the frozen file, not just an empty TAP
// result. This intentionally does not interpret dynamic test names or execute the module.
export async function corroborateTeamTestName(check: Check, cwd: string, selection: TeamTestSelection,
  { line, observedName }: { line: number; observedName: string }) {
  if (!Number.isSafeInteger(line) || line < 1 || typeof observedName !== "string" || !observedName.trim() ||
      observedName.length > 180 || observedName === selection.name || /[\p{C}]/u.test(observedName)) return false;
  const plan = await prepareTeamTest(check, cwd, selection).catch(() => undefined);
  if (!plan || plan.registered) return false;
  try {
    const file = await open(plan.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 128 * 1024) return false;
      const buffer = Buffer.alloc(stat.size + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead !== stat.size) return false;
      const source = buffer.subarray(0, bytesRead).toString("utf8");
      if (source.includes(selection.name)) return false;
      const declaration = source.split(/\r?\n/)[line - 1] ?? "";
      const names = [JSON.stringify(observedName), `'${observedName.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`];
      return names.some((name) => new RegExp(`^test\\(\\s*${escapePattern(name)}\\s*,`).test(declaration));
    } finally { await file.close(); }
  } catch { return false; }
}

// Execute only the immutable host-shaped plan that was shown to the operator.
// Test modules load candidate code as the local user. This is not a sandbox.
export async function executeTeamTest(plan: ReturnType<typeof nodeTestPlan>, signal?: AbortSignal, canLaunch?: () => boolean | Promise<boolean>) {
  const { check, cwd, executable, args, name, registered } = plan;
  const notRun = (details: string) => ({ id: check.id, status: "not run" as const, details });
  if (signal?.aborted) return notRun("The approved runner was interrupted.");
  let temp: string | undefined;
  try {
    temp = await mkdtemp(join(tmpdir(), "pi-team-check-"));
    const opts = { cwd, signal, timeout: 45_000, maxBuffer: 512 * 1024,
      env: { HOME: temp, TMPDIR: temp, PI_CHAT_VERIFICATION_CANDIDATE: await realpath(cwd) } };
    let stdout = "", code: unknown = 0;
    const allowed = canLaunch?.() ?? true;
    if (!(typeof allowed === "boolean" ? allowed : await allowed) || signal?.aborted) {
      return notRun("Execution unavailable: project trust, approval, candidate scope, or host plan was withdrawn before launch. No test was started.");
    }
    try { ({ stdout } = await exec(executable, args, opts)); }
    catch (error) {
      stdout = typeof error.stdout === "string" ? error.stdout : "";
      code = error.code;
      if (signal?.aborted || error.code === "ABORT_ERR") return notRun("Execution interrupted: the approved Node runner was aborted before a complete result.");
      // Only numeric child exit codes are completed test runs. Spawn failures, timeouts,
      // output-limit errors and other host failures must never be interpreted as empty TAP.
      if (typeof code !== "number") {
        const reason = code === "ETIMEDOUT" || error.killed
          ? "the approved Node runner timed out"
          : code === "ENOENT" ? "the approved Node executable or test runner could not be started"
            : "the approved Node runner failed before completing";
        return notRun(`Execution unavailable: ${reason}.`);
      }
    }
    if (signal?.aborted) return notRun("Execution interrupted: the approved Node runner was aborted before a complete result.");
    const status = observedTeamTest(stdout, code, name);
    const method = registered ? "Registered host Node test" : "Approved candidate Node test";
    if (status === "pass") return { id: check.id, status, details: `${method}: one selected test passed (${name}). ${check.expected}` };
    if (status === "fail") return { id: check.id, status, details: `${method}: one selected test failed (${name}). Expected: ${check.expected}` };
    const unresolved = notRun("No matching named test completed with an observable result. Check trusted dependencies, test availability, and the execution deadline.");
    // A runner/import failure, cancellation, or absence of a completed TAP summary
    // gives no authority to repair a test. A clean no-match is only a lead for Main.
    if (!registered && code === 0 && /^TAP version \d+\r?$/m.test(stdout) &&
        ["fail", "cancelled", "todo"].every((field) => [...stdout.matchAll(new RegExp(`^# ${field} (\\d+)\\r?$`, "gm"))].map((row) => row[1]).join() === "0")) {
      return { ...unresolved, cleanNoMatch: true as const };
    }
    // The approved process completed without a usable named result (e.g. an
    // import failed). This can be retried, but is never evidence of a defect.
    return { ...unresolved, inconclusive: true as const };
  } catch { return notRun("The approved runner could not start in this host."); }
  finally { if (temp) await rm(temp, { force: true, recursive: true }).catch(() => {}); }
}

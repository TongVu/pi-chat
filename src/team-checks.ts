import { execFile } from "node:child_process";
import { lstat, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
export async function prepareTeamTest(check: Check, cwd: string, selection?: TeamTestSelection) {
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
  const root = await realpath(cwd);
  const path = join(root, file);
  if (await realpath(path).catch(() => undefined) !== path || !(await lstat(path).catch(() => undefined))?.isFile()) return;
  return nodeTestPlan(check, cwd, path, name, false);
}

// Execute only the immutable host-shaped plan that was shown to the operator.
// Test modules load candidate code as the local user. This is not a sandbox.
export async function executeTeamTest(plan: ReturnType<typeof nodeTestPlan>, signal?: AbortSignal) {
  const { check, cwd, executable, args, name, registered } = plan;
  const notRun = (details: string) => ({ id: check.id, status: "not run" as const, details });
  if (signal?.aborted) return notRun("The approved runner was interrupted.");
  let temp: string | undefined;
  try {
    temp = await mkdtemp(join(tmpdir(), "pi-team-check-"));
    const opts = { cwd, signal, timeout: 45_000, maxBuffer: 512 * 1024,
      env: { HOME: temp, TMPDIR: temp, PI_CHAT_VERIFICATION_CANDIDATE: await realpath(cwd) } };
    let stdout = "", code: unknown = 0;
    try { ({ stdout } = await exec(executable, args, opts)); }
    catch (error) { stdout = typeof error.stdout === "string" ? error.stdout : ""; code = error.code; }
    if (signal?.aborted) return notRun("The approved runner was interrupted.");
    const status = observedTeamTest(stdout, code, name);
    const method = registered ? "Registered host Node test" : "Approved candidate Node test";
    if (status === "pass") return { id: check.id, status, details: `${method}: one selected test passed (${name}). ${check.expected}` };
    if (status === "fail") return { id: check.id, status, details: `${method}: one selected test failed (${name}). Expected: ${check.expected}` };
    return notRun("No matching named test completed with an observable result. Check trusted dependencies, test availability, and the execution deadline.");
  } catch { return notRun("The approved runner could not start in this host."); }
  finally { if (temp) await rm(temp, { force: true, recursive: true }).catch(() => {}); }
}

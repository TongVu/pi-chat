import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { createInterface } from "node:readline";

const bundledCodex = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex";

type QuotaWindow = { left: number; resetsAt?: number };
export type CodexQuota = { fiveHour?: QuotaWindow; weekly?: QuotaWindow };
type RateLimitWindow = { windowDurationMins?: unknown; usedPercent?: unknown; resetsAt?: unknown };

export function parseCodexQuota(quota?: { limitId?: string; primary?: RateLimitWindow; secondary?: RateLimitWindow }): CodexQuota | undefined {
  if (quota?.limitId && quota.limitId !== "codex") return;
  const windows = [quota?.primary, quota?.secondary];
  function readWindow(duration: number): QuotaWindow | undefined {
    const window = windows.find((entry) => entry?.windowDurationMins === duration);
    const used = window?.usedPercent;
    if (typeof used !== "number" || !Number.isFinite(used) || used < 0 || used > 100) return;
    // Codex reports the reset as a Unix timestamp in seconds.
    const resetsAt = window?.resetsAt;
    return { left: Math.round(100 - used), resetsAt: typeof resetsAt === "number" && Number.isSafeInteger(resetsAt) && resetsAt > 0 ? resetsAt : undefined };
  }
  const fiveHour = readWindow(300);
  const weekly = readWindow(7 * 24 * 60);
  return fiveHour || weekly ? { fiveHour, weekly } : undefined;
}

export function readCodexQuota(): Promise<CodexQuota | undefined> {
  const command = process.platform === "darwin" && existsSync(bundledCodex) ? bundledCodex : "codex";
  return new Promise((resolve) => {
    const child = spawn(command, ["app-server"], {
      cwd: homedir(),
      stdio: ["pipe", "pipe", "ignore"],
      signal: AbortSignal.timeout(8_000),
      killSignal: "SIGKILL",
      windowsHide: true,
    });
    const lines = createInterface({ input: child.stdout });
    let finished = false;
    function finish(quota?: CodexQuota) {
      if (finished) return;
      finished = true;
      resolve(quota);
      lines.close();
      if (!child.killed && child.exitCode === null) child.kill();
    }
    child.once("error", () => finish());
    child.once("close", () => finish());
    child.stdin.on("error", () => finish());
    const send = (message: object) => child.stdin.write(JSON.stringify(message) + "\n");
    lines.on("line", (line) => {
      let reply;
      try { reply = JSON.parse(line); } catch { return; }
      if (reply?.id === 1) {
        if (!reply.result) return finish();
        send({ method: "initialized" });
        send({ id: 2, method: "account/rateLimits/read" });
      } else if (reply?.id === 2) {
        const result = reply.result;
        const quota = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
        finish(parseCodexQuota(quota));
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "pi_chat", version: "0.1.0" } } });
  });
}

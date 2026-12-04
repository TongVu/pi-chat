import { randomUUID } from "node:crypto";
import { codingSandboxSupported, prepareCodingWorkspace, type CodingWorkspace } from "./coding-sandbox.ts";

type Job = {
  id: string; brief: string; state: "preparing" | "working" | "done" | "failed" | "stopped";
  cancel: AbortController; head?: string; omitted?: number; report?: string; error?: string;
  patch?: string; patchIssue?: string; usage?: unknown;
};
const active = (job: Job | undefined) => job?.state === "preparing" || job?.state === "working";

export function createCodingWorker({ cwd, openWorker, prepare = prepareCodingWorkspace, timeout = 5 * 60_000 }) {
  let job: Job | undefined;
  let enabled = false;
  let revision = 0;
  let draining = false;
  const snapshot = () => ({ supported: codingSandboxSupported, enabled, busy: draining,
    ...(job ? { id: job.id, state: job.state, brief: job.brief, head: job.head, omitted: job.omitted,
      report: job.report, error: job.error, patchIssue: job.patchIssue } : {}) });
  const stop = (id: string) => {
    if (!job || job.id !== id || !active(job)) return false;
    job.state = "stopped";
    job.cancel.abort();
    revision++;
    return true;
  };
  const setEnabled = (value: boolean) => {
    if (value && !codingSandboxSupported) throw new Error("The sandboxed coding worker is supported only on Linux.");
    enabled = value;
    if (!value && job) stop(job.id);
    revision++;
  };
  const invalidate = () => { if (job) stop(job.id); job = undefined; revision++; };
  const start = async (brief: string, signal?: AbortSignal) => {
    if (!enabled || !codingSandboxSupported || signal?.aborted) throw new Error("Enable the sandboxed coding worker for this chat before starting it.");
    if (draining) throw new Error("This chat already has an active coding worker.");
    if (typeof brief !== "string" || !brief.trim() || brief.length > 4_000) throw new Error("Give the worker one scoped task of up to 4,000 characters.");
    const current: Job = { id: randomUUID(), brief: brief.trim(), state: "preparing", cancel: new AbortController() };
    job = current;
    draining = true;
    revision++;
    const stateIsLive = () => job === current && active(current) && !current.cancel.signal.aborted;
    const abort = () => stop(current.id);
    // The Main tool's signal only owns the preparation. After that the named job
    // has its own Stop and deadline, so it can outlive this tool call and Main's turn.
    signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => {
      if (stateIsLive()) {
        current.state = "failed";
        current.error = "Coding worker reached its five-minute time limit.";
        current.cancel.abort();
        revision++;
      }
    }, timeout);
    const clean = async (workspace?: CodingWorkspace) => {
      clearTimeout(timer);
      await workspace?.close().catch(() => {});
      draining = false;
      revision++;
    };
    let workspace: CodingWorkspace | undefined;
    try {
      workspace = await prepare(cwd, current.cancel.signal);
      if (!stateIsLive()) throw new Error("Coding worker preparation was stopped.");
    } catch (error) {
      if (stateIsLive()) {
        current.state = "failed";
        current.error = error instanceof Error && /^Could not prepare a sandboxed source snapshot|^Open the chat at a Git checkout root|^The coding worker requires/.test(error.message) ? error.message : "Could not prepare a sandboxed source snapshot.";
      }
      await clean(workspace);
      return snapshot();
    } finally {
      signal?.removeEventListener("abort", abort);
    }
    const prepared = workspace;
    current.head = prepared.head;
    current.omitted = prepared.omitted;
    current.state = "working";
    revision++;
    let disposed = false;
    const dispose = (worker) => {
      if (disposed) return;
      disposed = true;
      try { void Promise.resolve(worker.abort()).catch(() => {}); } catch { /* best effort */ }
      try { worker.dispose(); } catch { /* best effort */ }
    };
    void (async () => {
      let worker;
      const cancelled = new Promise<undefined>((resolve) => current.cancel.signal.addEventListener("abort", () => resolve(undefined), { once: true }));
      try {
        const opening = Promise.resolve().then(() => openWorker(prepared));
        // Worker creation can finish after Stop. Never let a late session run.
        opening.then(late => { if (!stateIsLive() && !worker) dispose(late); }, () => {});
        worker = await Promise.race([opening, cancelled]);
        if (!worker || !stateIsLive()) return;
        const result = await Promise.race([worker.run(current.brief, { signal: current.cancel.signal }), cancelled]);
        if (!stateIsLive()) return;
        if (typeof result?.report !== "string" || !result.report.trim()) throw new Error("No report");
        const patch = await prepared.patch();
        if (!stateIsLive()) return;
        Object.assign(current, { state: "done", report: result.report.slice(0, 6_000), usage: result.usage, ...patch });
      } catch {
        if (stateIsLive()) Object.assign(current, { state: "failed", error: "No finalized coding worker result. Check model availability or try a narrower task." });
      } finally {
        if (worker) dispose(worker);
        await clean(prepared);
      }
    })();
    return snapshot();
  };
  const collect = (id: string) => {
    if (!job || id !== job.id) throw new Error("This coding worker job is no longer available in this chat branch.");
    const usage = job.usage;
    job.usage = undefined; // Attribute cost once, even if Main collects again.
    return { ...snapshot(), ...(job.state === "done" ? { patch: job.patch, usage } : {}) };
  };
  return { snapshot, start, stop, collect, invalidate, setEnabled, get revision() { return revision; }, get enabled() { return enabled; } };
}

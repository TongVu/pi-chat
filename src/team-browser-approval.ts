import { randomUUID } from "node:crypto";

/** Session-memory-only, single-slot browser decision gate. It deliberately has no persistence layer. */
export function createTeamBrowserApproval({ validate, execute, decline, onChange }: {
  validate: (binding: unknown) => Promise<void>;
  execute: (request: Readonly<{ requestId: string; binding: unknown; packet: unknown; plans: readonly unknown[] }>) => Promise<void>;
  decline?: (request: Readonly<{ requestId: string; binding: unknown; packet: unknown; plans: readonly unknown[] }>) => Promise<void>;
  onChange?: () => void;
}) {
  let current: { id: string; binding: unknown; packet: unknown; plans: readonly unknown[]; state: "pending" | "approved" | "declined" | "stale" | "completed" | "failed"; receipt?: { decision: "approve" | "decline"; message: string } } | undefined;
  const clone = <T>(value: T): T => structuredClone(value);
  const snapshot = () => current ? { requestId: current.id, state: current.state, receipt: current.receipt && clone(current.receipt) } : undefined;
  return {
    snapshot,
    isApproved(requestId: string) { return current?.id === requestId && current.state === "approved"; },
    isPendingFor(binding: unknown) {
      return current?.state === "pending" && JSON.stringify(current.binding) === JSON.stringify(binding);
    },
    stage(binding: unknown, packet: unknown, plans: readonly unknown[]) {
      if (current && ["pending", "approved"].includes(current.state)) throw new Error("A Teams browser decision is already pending or executing.");
      const request = { id: randomUUID(), binding: clone(binding), packet: clone(packet), plans: clone(plans), state: "pending" as const };
      current = request;
      onChange?.();
      return request.id;
    },
    async packet(requestId: string) {
      const request = current;
      if (!request || request.id !== requestId || request.state !== "pending") throw new Error("This Teams review request is no longer pending.");
      try { await validate(clone(request.binding)); }
      catch (error) {
        if (current === request && request.state === "pending") { request.state = "stale"; onChange?.(); }
        throw error;
      }
      if (current !== request || request.state !== "pending") throw new Error("This Teams review request is no longer pending.");
      return clone({ requestId: request.id, binding: request.binding, ...request.packet as object, plans: request.plans });
    },
    decide(requestId: string, decision: "approve" | "decline") {
      const request = current;
      if (!request || request.id !== requestId || request.state !== "pending") throw new Error("This Teams decision is stale or already recorded.");
      // Claim synchronously before any validation or execution await, preventing racing POSTs.
      request.state = decision === "approve" ? "approved" : "declined";
      request.receipt = { decision, message: decision === "approve" ? "Approval recorded. Tests may run; no changes are applied." : "Declined. Required checks were not run; no implementation repair was requested." };
      onChange?.();
      if (decision === "decline") void (async () => {
        try { await decline?.(clone({ requestId: request.id, binding: request.binding, packet: request.packet, plans: request.plans })); }
        catch (error) {
          if (current === request && request.state === "declined") {
            request.state = "failed";
            request.receipt = { decision: "decline", message: `Decline recorded, but Teams could not update its verification state: ${String(error?.message ?? error).slice(0, 300)}` };
            onChange?.();
          }
        }
      })();
      if (decision === "approve") void (async () => {
        try {
          await validate(clone(request.binding));
          await execute(clone({ requestId: request.id, binding: request.binding, packet: request.packet, plans: request.plans }));
          if (current === request && request.state === "approved") {
            request.state = "completed";
            request.receipt = { decision: "approve", message: "Approval recorded; execution finished. See Teams for observed test results. No changes were applied." };
            onChange?.();
          }
        } catch (error) {
          if (current === request && request.state === "approved") {
            request.state = "failed";
            request.receipt = { decision: "approve", message: `Approval recorded, but execution did not complete: ${String(error?.message ?? error).slice(0, 300)}` };
            onChange?.();
          }
        }
      })();
      return clone(request.receipt);
    },
    invalidate() {
      if (current && ["pending", "approved"].includes(current.state)) {
        current.state = "stale";
        current.receipt = undefined;
        onChange?.();
      }
    },
  };
}

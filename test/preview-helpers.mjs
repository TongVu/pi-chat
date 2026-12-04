// Offline preview of the real Main chat page, helper runner and HTTP API.
import { setTimeout as delay } from "node:timers/promises";
import { createAgentTeam } from "../src/agent-team.ts";
import { createHelpers } from "../src/helpers.ts";
import { startChatServer } from "../src/server.ts";

const model = { provider: "openai", id: "gpt-6-luna" };
const key = JSON.stringify([model.provider, model.id]);
const source = "export const previewStatus = 'ready';";
const branch = [];
const message = (role, content) => branch.push({ id: `preview-${branch.length + 1}`, type: "message", message: { role, content } });
message("assistant", "**Offline helper preview.** Click **Open Agents** in the composer to see that helpers are allowed for this chat. Send a plain message such as “Trace the status and look for gaps”, then select Verifier to see **Limited coverage** from a simulated literal-content search. The simulated findings are deliberately long so you can check that the details scroll without resizing the sidebar. Wait for both to finish, or try **Stop helpers** after one finishes.");

const runner = createHelpers({
  cwd: process.cwd(),
  models: () => [{ key, label: "GPT-6 Luna (openai)", efforts: ["low", "medium", "high"] }],
  resolveModel: (choice, effort) => choice === key ? { model, effort } : undefined,
  createFileTools: async () => ({
    read: async () => ({ path: "preview/status.js", text: source }),
    list: async () => ({ paths: ["preview/status.js"], complete: true }),
    search: async () => ({ matches: [{ path: "preview/status.js", line: 1, text: source }], complete: false,
      reason: "enumeration-limit", scanned: 1, enumerationLimited: true, guidance: "Narrow to a relative project subtree or read a known file directly." }),
  }),
  openWorker: async ({ model: selection, thinkingLevel, tools }) => ({
    model: selection.model, thinkingLevel,
    async run(brief, { signal }) {
      const scout = brief.startsWith("Trace");
      await delay(400, undefined, { signal });
      const evidence = scout ? await tools.read("preview/status.js") : await tools.search("previewStatus", "preview");
      await delay(scout ? 1_600 : 11_600, undefined, { signal });
      const line = scout ? `The exported fixture value is visible in ${evidence.path}: ${evidence.text}`
        : `The ${evidence.complete ? "complete" : "limited"} fixture search found ${evidence.matches[0].path}:${evidence.matches[0].line}. This does not prove that a caller uses it or that tests passed.`;
      return { report: Array.from({ length: 28 }, (_, i) => `${i + 1}. ${line}`).join("\n\n") };
    },
  }),
});

const unexpected = () => { throw new Error("The offline fixture cannot start Teams or touch a workspace"); };
const team = createAgentTeam({ prepare: unexpected, saveAttachments: unexpected, openWorker: unexpected, modelChoices: [
  { key: "openai/gpt-6.2-sol", label: "GPT-6.2 Sol (openai)", efforts: ["low", "medium", "high"] },
  { key: "openai/gpt-6-luna", label: "GPT-6 Luna (openai)", efforts: ["low", "medium", "high"] },
] });
let pending, autoEnabled = false;
const server = await startChatServer({
  ttlMs: 8 * 60 * 60_000,
  onClose: () => pending?.controller.abort(),
  chat: {
    helpers: runner,
    team,
    teamDelegation: { get: () => autoEnabled, set: (enabled) => { autoEnabled = enabled; } },
    getBranch: () => branch,
    isIdle: () => pending === undefined,
    getSessionName: () => "Read-only helpers preview",
    getSessionId: () => "helpers-preview",
    getStoppableRequestId: () => pending?.id,
    onStop: () => pending?.controller.abort(),
    async onSend(content, requestId, provenance) {
      message("user", content);
      if (!requestId || !provenance?.helperEligible || !runner.arm(requestId, 0)) {
        message("assistant", "Main handled this offline message without starting helpers.");
        return;
      }
      const controller = new AbortController();
      pending = { id: requestId, controller };
      void runner.dispatch([
        { id: "scout", brief: "Trace the fixture's exported status." },
        { id: "verifier", brief: "Find what the fixture cannot establish about its callers." },
      ], { requestId, branch: 0, signal: controller.signal }).then((outcomes) => {
        message("assistant", `Offline preview: ${outcomes.map(({ id, status }) => `${id} ${status}`).join("; ")}. No provider call or project file read took place.`);
      }).catch(() => message("assistant", "The offline preview could not dispatch the helpers.")).finally(() => {
        runner.invalidate();
        pending = undefined;
      });
    },
  },
});
process.once("SIGINT", server.close);
process.once("SIGTERM", server.close);
console.log(server.url);

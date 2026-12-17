import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { startChatServer } from "../src/server.ts";

const chapters = [
  ["Message mapping", "Every message in the fictional Moonpost service is addressed to a lantern rather than a person. Northwind preserves the lantern's original name in a side field. Tidelight instead looks up a stable lantern number before filing the letter.", "Keep the familiar label for the operator.", "Store the stable lantern number for later reconciliation."],
  ["Dispatch order", "The Northwind ledger shows letters in arrival order. Tidelight shows the nearest requested delivery first. Evening clerks can follow either sequence, provided the ranking is printed on the queue.", "Record new arrivals before decorations.", "Label the ordering explicitly when displaying a mixed queue."],
  ["Quiet-hour windows", "A late delivery can stay in the blue tray overnight, without ringing the public bell. Northwind stores the reason with the delayed item; Tidelight records a short receipt in the tray index.", "Do not confuse a held item with a completed delivery.", "Leave an explanation the morning clerk can understand."],
  ["HTTP contract", "Both fictional gateways accept an envelope for one lantern at a time. Northwind returns a receipt as soon as it files the letter. Tidelight returns a tracking ticket and lets the clerk look up the later receipt.", "Separate accepted letters from delivered letters.", "Use a repeated ticket to recover the same receipt."],
  ["Reading the ledger", "The ledger groups sealed letters under each lantern. Northwind prints the lantern name at the start of a group, while Tidelight repeats the label on every line when a log is copied out.", "Scan a heading before reading its entries.", "Keep copied entries understandable without the heading."],
  ["Handling exceptions", "A damaged seal is set aside for manual review. Both designs preserve the original letter, but their visible receipts describe the exception at different levels of detail.", "Capture the reason, not the operator's private note.", "Clarify which exceptions can be resolved by resubmitting."],
  ["Daily summary", "Northwind counts the original filing labels. Tidelight groups by the final lantern number. When a label changes midway through a day, the two reports can differ while still describing the same queue.", "Include the time range in the report.", "Distinguish entries that were reassigned during that range."],
];

const markdown = [
  "# Moonpost design comparison: Northwind vs. Tidelight",
  "This fictional project routes letters to paper lanterns for an imaginary festival. Northwind emphasizes a simple shared ledger; Tidelight emphasizes a stable ticket that can be carried between clerks. The two designs illustrate different ways to follow a letter without changing its content.",
  ...chapters.map(([title, prose, first, second]) => [
    `## ${title}`, prose,
    `- ${first}\n  - Keep a separate record when a lantern's display name changes.\n- ${second}`,
    "| Design | Ledger decision |\n| --- | --- |\n| Northwind | Keep a **named record** |\n| Tidelight | Keep a `numbered ticket` |",
    "```js\nconst lantern = { label: \"Moon & Violet 🌙\", ticket: \"L-42\" };\n```",
    "A clerk can compare the named record and the numbered ticket without assuming that one approach is always preferable.",
  ].join("\n\n")),
  "## Recommendation\n\nStart with the named record if the service stays on one desk. Use stable tickets if multiple desks need to recover the same result. Either design should preserve the letter as filed and make the source of a receipt easy to find.",
].join("\n\n");

export async function startSideChatPreview() {
  const branch = [
    { type: "message", id: "moonpost-question", message: { role: "user", content: "Compare two fictional ways to track Moonpost letters for the lantern festival." } },
    { type: "message", id: "moonpost-comparison", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: markdown }] } },
  ];
  let note = "", attachments = [];
  const calls = [];
  const listener = await startChatServer({ ttlMs: 8 * 60 * 60_000, chat: {
    getBranch: () => branch,
    isIdle: () => true,
    getSessionId: () => "moonpost-preview",
    getSessionName: () => "Moonpost comparison",
    onSend: async () => { throw new Error("This offline preview only answers side questions."); },
    noteStore: {
      read: async () => note, write: async (_id, text) => { note = text; },
      readAttachments: async () => attachments, writeAttachments: async (_id, items) => { attachments = items; },
    },
    async completeSideChat({ ground, history, question, signal }) {
      const { selectedPassage, sourceReply } = JSON.parse(ground);
      calls.push({ selectedPassage, sourceReply, history, question });
      await delay(300, undefined, { signal });
      const summary = selectedPassage.trim().replace(/\s+/g, " ");
      const chapter = chapters.find(([title]) => sourceReply.includes(`## ${title}\n`) && summary.includes(title));
      const explanation = chapter?.[1] ?? "Compare the clerk's recovery path: Northwind uses the named record while Tidelight uses the numbered ticket.";
      const previous = history.at(-1);
      const conversation = previous ? `Continuing from “${previous.question}”: ` : "";
      return `${conversation}On “${summary}”, you asked “${question}”. ${explanation}`;
    },
  } });
  return { ...listener, calls };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const preview = await startSideChatPreview();
  process.once("SIGINT", preview.close);
  process.once("SIGTERM", preview.close);
  console.log(preview.url);
}

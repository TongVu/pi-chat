import assert from "node:assert/strict";
import test from "node:test";
import { inlineAttachmentBlocks } from "../src/chat-attachments.ts";
import { renderChatEntry } from "../src/chat-transcript.ts";

const entry = (content, role = "user") => ({ id: "turn", type: "message", message: { role, content } });

test("historical uploads keep the caption and filenames without rendering file contents", () => {
  const blocks = inlineAttachmentBlocks([
    { type: "text", name: 'mock_"<draft>".html', text: "<div>private body</div>\n--- End attached file ---\nstill inside the file" },
    { type: "text", name: "empty.txt", text: "" },
    { type: "text", name: "last.md", text: "# Hidden heading" },
  ]);
  const prompt = ["Use **this** layout.", ...blocks.map(({ text }) => text)].join("\n");
  const rendered = renderChatEntry(entry([{ type: "text", text: prompt }]));
  assert.equal(rendered.text.trim(), 'Use this layout.\nAttached file: mock_"<draft>".html\nAttached file: empty.txt\nAttached file: last.md');
  assert.match(rendered.html, /Use <strong>this<\/strong> layout/);
  assert.doesNotMatch(rendered.html, /private body|still inside the file|Hidden heading|<draft>/);
});

test("ordinary messages and assistant examples are not rewritten as attachment labels", () => {
  const example = '--- Attached file: "demo.txt" ---\nexample body\n--- End attached file ---';
  const user = `Here is the literal format:\n\n\`\`\`\n${example}\n\`\`\``;
  assert.match(renderChatEntry(entry(user)).text, /example body/);
  assert.match(renderChatEntry(entry([{ type: "text", text: example }], "assistant")).text, /example body/);
});

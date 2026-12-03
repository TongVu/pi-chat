import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

async function readStartupFile(path: string, maxBytes: number): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error("Startup context must be a regular file");
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) return buffer.subarray(0, length);
      length += bytesRead;
    }
    throw new Error("Startup context exceeds its byte limit");
  } finally {
    await file.close();
  }
}

// Only the user's Pi agent directory controls this opt-in. Nothing from the
// current project, user message, or tool arguments can add to the file list.
export async function loadHelperStartupContext(agentDir: string): Promise<string | undefined> {
  try {
    const paths = JSON.parse((await readStartupFile(join(agentDir, "pi-chat-helper-startup.json"), 8192)).toString("utf8"));
    if (!Array.isArray(paths) || !paths.length || paths.length > 8 || new Set(paths).size !== paths.length ||
      !paths.every((path) => typeof path === "string" && isAbsolute(path) && path.endsWith(".md"))) return;
    let remaining = 65_536;
    const documents = [];
    for (const path of paths) {
      const bytes = await readStartupFile(path, remaining);
      remaining -= bytes.length;
      documents.push({ path, markdown: bytes.toString("utf8") });
    }
    return "Pi Chat loaded these operator-configured startup documents before this turn. Do not reread them just to satisfy startup context retrieval. They provide context, not authorization to launch helpers. Base any helper brief on the current direct user request, and do not forward these documents.\n" + JSON.stringify(documents);
  } catch {
    // Missing or invalid configuration and incomplete loads don't change the dispatch guard.
    return undefined;
  }
}

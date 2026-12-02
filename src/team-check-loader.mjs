import { registerHooks, isBuiltin } from "node:module";
import { pathToFileURL } from "node:url";
import { sep } from "node:path";

// A bound candidate has no local dependencies. Resolve its bare package imports
// against the trusted host installation, without touching the worktree.
const root = process.env.PI_CHAT_VERIFICATION_CANDIDATE;
if (root) {
  const prefix = pathToFileURL(root + sep).href;
  registerHooks({ resolve(specifier, context, nextResolve) {
    const bare = /^(?:@[^/]+\/)?[a-zA-Z0-9][a-zA-Z0-9._-]*(?:\/[^:#]*)?$/.test(specifier) && !isBuiltin(specifier);
    return nextResolve(specifier, bare && context.parentURL?.startsWith(prefix) ? { ...context, parentURL: import.meta.url } : context);
  } });
}

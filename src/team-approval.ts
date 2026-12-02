import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

type ApprovalPlan = {
  readonly check: { readonly id: string; readonly observe: string; readonly expected: string };
  readonly executable: string;
  readonly args: readonly string[];
};

const title = "Run Teams verification tests?";
// Display exact JSON values without allowing control sequences or ambiguous terminal column widths.
const json = (value: string | readonly string[]) => JSON.stringify(value).replace(/[^\x20-\x7e]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);

export async function requestTeamApproval(ui: ExtensionContext["ui"], workspace: string, candidateId: string,
  plans: readonly ApprovalPlan[], signal?: AbortSignal, timeoutMs = 60_000): Promise<boolean> {
  if (signal?.aborted || !plans.length) return false;
  const details = [
    "These tests load candidate code as your local user; this is not a sandbox.",
    `Workspace: ${json(workspace)}`,
    `Candidate: ${json(candidateId)}`,
    ...plans.flatMap(({ check, executable, args }) => ["", `Check: ${json(check.id)}`, `Observe: ${json(check.observe)}`,
      `Expected: ${json(check.expected)}`, `Executable: ${json(executable)}`, `Arguments: ${json(args)}`]),
  ];
  return (await ui.custom<boolean>((tui, theme, keybindings, done) => {
    let offset = 0, pageSize = 1, widthSeen = 0, lines: string[] = [], closed = false;
    const finish = (approved: boolean) => {
      if (closed) return;
      closed = true;
      done(approved && !signal?.aborted);
    };
    const cancel = () => finish(false);
    const timer = setTimeout(cancel, timeoutMs);
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) queueMicrotask(cancel);
    return {
      render(width: number) {
        width = Math.max(1, width);
        if (widthSeen !== width) {
          widthSeen = width;
          // All detail characters are printable ASCII, so splitting preserves the exact JSON text.
          lines = details.flatMap(line => Array.from({ length: Math.max(1, Math.ceil(line.length / width)) },
            (_, index) => line.slice(index * width, (index + 1) * width)));
        }
        pageSize = Math.max(1, Math.min(24, tui.terminal.rows - 6));
        offset = Math.min(offset, Math.max(0, lines.length - pageSize));
        return [theme.fg("accent", `${title} (${plans.length})`.slice(0, width)),
          ...lines.slice(offset, offset + pageSize),
          theme.fg("dim", `${offset + 1}-${Math.min(offset + pageSize, lines.length)}/${lines.length}  Up/Down, PgUp/PgDn`.slice(0, width)),
          theme.fg("accent", "A Approve | Esc Cancel".slice(0, width))];
      },
      handleInput(data: string) {
        if (data === "a" || data === "A") return finish(true);
        if (keybindings.matches(data, "tui.select.cancel")) return cancel();
        const step = keybindings.matches(data, "tui.select.up") ? -1 : keybindings.matches(data, "tui.select.down") ? 1 :
          keybindings.matches(data, "tui.select.pageUp") ? -pageSize : keybindings.matches(data, "tui.select.pageDown") ? pageSize : 0;
        if (!step) return;
        offset = Math.max(0, Math.min(offset + step, lines.length - pageSize));
        tui.requestRender();
      },
      invalidate() { widthSeen = 0; },
      dispose() { clearTimeout(timer); signal?.removeEventListener("abort", cancel); },
    };
  }, { overlay: true, overlayOptions: { width: "95%", margin: 1 }, blocked: { kind: "permission", message: title } })) === true;
}

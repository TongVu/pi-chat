import type { createChatNoteStore } from "./chat-notes.ts";

type NoteStore = ReturnType<typeof createChatNoteStore>;
type Attachments = Awaited<ReturnType<NoteStore["readAttachments"]>>;
type DelegationDraft = { user: string; branch: number; generation: number; brief: string; attachments: Attachments; includeProductOwner: boolean };

export const productOwnerDirective = "Include Product Owner for shaping.";
function productOwnerChoice(request: string, selected: boolean) {
  if (typeof selected !== "boolean" || (selected && request.split(/\r?\n/, 1)[0]?.trim() !== productOwnerDirective)) {
    throw new Error(`Only set includeProductOwner when the current direct request begins with the exact line ‘${productOwnerDirective}’`);
  }
  return selected;
}

function checkedBrief(brief: string) {
  const text = brief.trim();
  if (!text || text.length > 32_000) throw new Error("Prepare a nonempty team brief of up to 32,000 characters.");
  return text;
}

export function createTeamDelegation() {
  let draft: DelegationDraft | undefined;
  let lastStart: string | undefined;
  let preparing: string | undefined;

  return {
    autoDelegate: false,
    async prepare({ user, branch, generation, message, brief, includeNote, includeProductOwner = false, readAttachments, current }: {
      user: string; branch: number; generation: number; message: string; brief: string; includeNote: boolean; includeProductOwner?: boolean;
      readAttachments: () => Promise<Attachments>; current: () => boolean;
    }) {
      if (/^start team$/i.test(message.trim())) throw new Error("Confirm the existing brief instead of preparing a new one.");
      if (preparing) throw new Error("A team brief is already being prepared.");
      if (lastStart === user || draft?.user === user) throw new Error("This message already prepared or started a team brief.");
      if (includeNote && !/\bmarkdown note\b/i.test(message)) throw new Error("Ask the user to specify the Markdown note before including its attachments.");
      brief = checkedBrief(brief);
      const selected = productOwnerChoice(message, includeProductOwner);
      preparing = user;
      try {
        const attachments = includeNote ? await readAttachments() : [];
        if (!current()) throw new Error("Main chat changed while preparing the brief. Nothing was sent.");
        draft = { user, branch, generation, brief, attachments, includeProductOwner: selected };
        return { brief, attachments: attachments.map(({ name }) => name), started: false, includeProductOwner: selected };
      } finally {
        preparing = undefined;
      }
    },
    startAutomatically(user: string, branch: number, generation: number, brief: string, start: (draft: DelegationDraft) => void,
      request = "", includeProductOwner = false) {
      if (!this.autoDelegate) throw new Error("Auto-delegate to Teams is off. Nothing was sent.");
      if (preparing || lastStart === user || draft?.user === user) {
        throw new Error("This request already prepared or started a Teams brief.");
      }
      brief = checkedBrief(brief);
      const selected = productOwnerChoice(request, includeProductOwner);
      start({ user, branch, generation, brief, attachments: [], includeProductOwner: selected });
      lastStart = user;
      draft = undefined;
      return { brief, attachments: [], started: true, includeProductOwner: selected };
    },
    confirm(user: string, previousUser: string | undefined, branch: number, generation: number, message: string, start: (draft: DelegationDraft) => void) {
      if (!draft || !/^start team$/i.test(message.trim()) || previousUser !== draft.user || user === draft.user ||
          branch !== draft.branch || generation !== draft.generation) {
        throw new Error("To confirm, reply ‘Start team’ directly after the prepared brief. If your request changed, prepare a new brief first.");
      }
      const { brief, attachments, includeProductOwner } = draft;
      start(draft);
      lastStart = user;
      draft = undefined;
      return { brief, attachments: attachments.map(({ name }) => name), started: true, includeProductOwner };
    },
  };
}

# Pi Chat guide

For installation and the first launch, see the [README](../README.md#install).
After installing the dependencies, you can try the extension without registering
it: run `pi --extension /path/to/pi-chat/src/index.ts --dashboard`, replacing
`/path/to/pi-chat` with the checkout’s absolute path. Both regular and fullscreen
terminal modes work.

## Live browser chat

1. Open or create a chat from the dashboard. To attach directly to an
   already-running Pi session, run `/chat` in its terminal, or use `/chat link`
   to open the link yourself. A named session appears by name in its browser tab.
2. Type a message in the bottom composer, or select text in a Pi reply and press
   **Enter** or click **Add annotation** to write a question. You can also copy the selected text
   normally without opening the dialog. Use **Copy response** at the bottom of a
   reply to copy its original Markdown, or hover over a code block and use
   **Copy code** to copy just the code without the Markdown fences. The code
   button is also available via Tab and is always visible on touch screens.
   Keep reusable Markdown in the left sidebar's note;
   it saves locally per chat in Pi's data directory, survives closing and
   reopening `/chat`, and can be previewed or copied as Markdown. The dots stay
   centered on the left as you scroll; the current turn is blue.
   Hover over the dots to open a scrollable list with up to four lines of preview
   per message. Click a dot or list row to jump to that message. On touch, tap a
   dot to open the list; with a keyboard, focus a dot and press **Right Arrow**
   to enter the list.
3. Press **Enter** or click **💬** to send an ordinary message.
   In the annotation dialog, **Enter** adds the question to the draft without
   sending it. **Shift+Enter** inserts a newline in either field. Click
   **Send questions** to submit the annotation batch. You can paste a screenshot into an annotation's comment
   field or attach images with its clipboard button. Each question keeps its own
   images. These are separate sends: each leaves the other draft untouched and
   clears its own draft only after Pi accepts it. The terminal draft is untouched.
   While Pi is working on your browser message, click **✍️** to stop the reply
   and restore the text and attachments to the composer. Edit the draft, then
   resend once Pi is idle. The original turn stays in the transcript; stopping
   does not undo actions Pi already took.
4. New messages appear in the same tab as Pi finishes them. The composer border
   and status dot pulse amber while Pi is working unless reduced motion is set.
   The composer dot turns green when Pi is ready. The chat title shows a labeled
   status badge, and the browser tab shows the status in its icon and title.
   Replies aren't streamed token by token. If Pi needs an approval or other interactive input, use the terminal.

Click **👾** in the composer to view or change this chat’s model and thinking effort. Type in the model field to filter Pi’s model cycle, then click a result or choose it with the arrow keys and Enter. Click any thinking level supported by the model to select it. The active level is highlighted. Changes are available when Pi is idle and do not affect defaults for new chats.

Click the **Context usage** ring in the composer to see Pi's estimated token usage and the model's context limit. Click **Compact chat** when Pi is idle and confirm to summarize older context without removing messages from the transcript. After compaction, Pi reports usage again after its next reply.

The live chat toolbar sits just above the divider between messages and the composer.
Click the title to rename the session, or use the panel icons to show or hide
notes and annotations on the left or the chat explorer on the right. On narrow
screens, notes and annotations sit below the chat and the explorer opens from
the right edge.

With the chat tab focused, use **Option+Shift** on macOS or **Ctrl+Shift** on Linux
with **1** to switch to the terminal tab running that chat, **2** to toggle notes
and annotations, or **3** to toggle the explorer. Switching to the terminal is the
same as clicking **Switch to Terminal**: it does not start Pi, open a new tab, or
send text to the terminal.
On macOS, use Terminal.app and allow Terminal Automation if prompted. On Linux,
Kitty needs a local remote-control socket. For example, in `kitty.conf`, use:

```conf
allow_remote_control socket-only
listen_on unix:${XDG_RUNTIME_DIR}/kitty-{kitty_pid}
```

Use this path only if `XDG_RUNTIME_DIR` is set to your private runtime directory.
Restart Kitty and start Pi directly in a new Kitty shell so Pi inherits the socket
address. On Wayland, the compositor may not bring Kitty in front of the browser.

Drop files onto the composer, click **Attach files** to pick them, or paste a
screenshot. Dropping a file keeps your draft intact and doesn't send it. Draft
images show a thumbnail; click it or the filename to inspect a larger preview.
Sent images can also be opened from the thumbnails in the conversation. Send
up to 10 UTF-8 text/code files or PNG, JPEG, GIF, WebP, and SVG images, with or
without a message. The browser converts SVGs to PNG for preview and sending,
scaling the longest edge to at most 2048 pixels. Limits are 5 MiB per file
and 10 MiB combined, before and after conversion. The same image limits apply
across an annotation batch. To edit an original file already on Pi’s machine,
paste its full path into your message instead of attaching it.

UTF-8 build logs can contain ANSI color codes, which are removed from inline
text. If text attachments total more than 512 KiB, Pi Chat saves the original
bytes in a private `.pi-chat-attachments` directory under Pi's session storage
(or Pi's agent directory for in-memory sessions). Pi receives their
local paths instead of their contents and can search or read excerpts with its
file tools. These copies stay on disk after the chat closes so resumed chats
can still read them.
PDFs, Office documents, and archives aren't supported.
Images sent to Pi require an image-capable model and must not be blocked in Pi settings.

The sidebar note also accepts pasted screenshots and files via its paperclip,
with the same types and upload limits as the composer, plus a 128 KiB combined
limit for note text attachments. Click an image to preview it
or a text filename to download it. Attachments are saved with the note for that
session, not sent to Pi. **Copy note Markdown** still copies only the text.

Chat submissions start a normal Pi turn with the session's model and tools. They
aren't interpreted as slash commands. If a send can't be confirmed, the draft stays
in the browser; retrying the unchanged send checks the same request rather than
starting another turn. If Pi never confirms it, check the terminal and reopen the
chat before sending again. Live chat was verified with Pi 1.5.2.

## Read-only Main helpers

**Let Main use helpers** is on by default in live Main chat. Uncheck it in **Agents → Sub-agents** to opt out for the current running chat. This permission lets Main choose helpers on an ordinary user request; opening settings or toggling permission never starts work. It is independent of **Auto-delegate to Teams**. Helpers are isolated read-only workers, are not available to Teams, and cannot be invoked from custom handoffs. Main may use Scout, Verifier, both for independent work, or neither. Each request is limited to two helper starts total. A job times out after 90 seconds without successful file progress or a report, and never runs longer than three minutes. Give Main a known file, narrow subtree, or exact term when possible so a helper can return sooner. Helper briefs, bounded file-read/search activity, launch model/effort, findings and errors are available by selecting the **Scout** or **Verifier** card in the **Sub-agents** panel, under **Team** in the right-hand **Agents** panel. Each card shows live status and opens a separate dialog for settings and run details. A small status line above the composer shows when a helper is working; Main remains responsible for verifying and synthesizing the final answer. **Stop helpers** cancels active helper jobs without cancelling Main and keeps completed findings. Helpers can only inspect bounded relative source paths inside the active project; Git metadata, credential paths and links are excluded. `helper_search` matches literal file contents (not regexes or filenames); `helper_list` discovers paths only. Both return explicit coverage, and an incomplete scan must not be read as a no-match. Discovery allows 8 list/search operations per job, at most 40 enumerated paths, 24 scanned files per search, 1 MiB scanned per search, and 4 MiB scanned per job; one four-second deadline covers each full discovery operation. Each job can have one direct read and one discovery operation in flight; across jobs, at most four native reader children run at once. Busy admissions are rejected rather than queued. Direct reads have a separate allowance of 48 successful reads / 512 KiB, with a 96 KiB reservation before each reader call and a 64-attempt hard ceiling; successful reads settle to their actual byte size, while failed calls conservatively retain their reservation unless rejected as busy or denied before content access. Search similarly reserves up to 96 KiB before each scan child and settles successful reads to actual bytes; an exhausted job scan budget is reported before starting another enumeration, while list and direct reads remain available. The backend memoizes at most 64 definitive rooted path denials per job; systemic, busy, timeout, cancellation, and setup outcomes are not cached. Native calls require a versioned invocation as well as framed output, so a legacy binary cannot be mistaken for source content; stale binaries fail closed with trusted-reader rebuild guidance. Limit exhaustion is explicit and suggests narrowing to a normalized relative subtree or reading a known file directly. Absolute paths, `~`, traversal, backslashes, private components, and links are rejected; do not ask helpers to inspect sibling worktrees, `.git`, or home directories. Secure file access is available on supported macOS/Linux systems when the trusted reader is built with `npm run build:helper-reader`; if its kernel containment primitives are unavailable, file access fails closed. They do not receive Main history, attachments, notes, or project/user extensions.

Each helper defaults to **OpenAI GPT-6 Luna / High**. Model and effort are independent per helper and saved for this chat; unavailable choices must be selected explicitly rather than silently substituted. The actual settings are fixed for each run. A browser closing does not itself cancel an active parent turn. **Trusted-install requirement:** before using helpers for project research, build the standalone rooted reader from a trusted Pi Chat installation with `npm run build:helper-reader` and run `npm run check` from that same install. This compiles the bundled C source to a platform executable (not a Node addon); do not build or load it from an untrusted workspace. Linux access uses `openat2` with beneath/no-symlink/no-magic-link/no-cross-device resolution and revalidates rooted descriptors; macOS uses its beneath/no-follow open rules and descriptor revalidation. Missing binaries, unsupported systems, or unavailable containment primitives fail closed. Run `npm run preview:helpers` from the repository root to launch the integrated loopback page with the real chat server, helper controller, and Teams UI. Open the printed URL and send a plain request; helpers are already allowed. Scout reads an in-memory fixture; Verifier simulates a limited literal-content search with a hit. Open Verifier’s card to see **Limited coverage** in File activity. Wait for both reports to inspect scrolling, or send another request and try stopping after Scout finishes. This preview makes no provider calls, project reads, workspace preparation, or file mutations; its Teams worker and workspace callbacks throw if invoked. Stop the preview with Ctrl-C. Automated UI assertions run under jsdom; native WebKit layout has also been accepted at desktop and narrow viewport sizes by Main.

Both persistent pet cards remain visible while the monitor is open, including when idle (`Ready`). Expand either card to inspect its exact assigned brief, bounded file activity, launch settings, finding, or error. Use its searchable model picker and supported effort buttons to configure that pet independently; arrow keys and Enter choose a model, Escape closes the picker, and Enter never sends the chat draft. A model/effort change applies only to a later run. If a saved/default choice is no longer available, the monitor explains that and requires an explicit supported selection. File activity distinguishes path listing and literal-content search and labels completed discovery as complete for its scope, limited, or failed. Limited or failed discovery cannot establish that no matches exist. **Finished** means the worker produced a report, not that its evidence was independently verified. Helper output is displayed as text, not rendered markup. The monitor is part of live Main chat and does not expose a separate helper conversation.

**Review an exact Git diff:** ask Main in the live web chat to use Scout or Verifier to review the change, naming the worktree and base branch if needed. Main collects the diff and relevant source excerpts with its own tools and shows the exact packet in the chat. Reply **Run helper review** on the next turn to send that packet to the selected helpers. Only the shown briefs and evidence go to the helpers (32 KiB combined for the diff and excerpts); the review workers have no file, Git, or shell tools. They reason from that snapshot and must call out missing context. Another reply, a fresh chat, or branch navigation invalidates the pending packet. For a larger change, ask Main to select a complete diff for a narrower part of the review.

If Main has to load standing notes at startup, you can list them in `pi-chat-helper-startup.json` in your **user Pi agent directory** (normally `~/.pi/agent`). Use a JSON array of up to eight absolute `.md` paths, with at most 64 KiB of text total. List only notes you trust and are willing to send to Main's model provider. Pi Chat loads them into Main's prompt before an eligible helper-enabled turn; it does not include them in helper prompts. A missing or invalid list is ignored. This does not authorize a helper start or waive the guard against dispatch after ordinary tool calls, notes, attachments, or handoffs.

## Sandboxed coding worker (experimental)

In a trusted Git project on Linux, open **Agents → Sub-agents** and turn on **Allow sandboxed coding worker** for the running chat. Then give Main a task with an independent part it can delegate. Startup copies the snapshot first; Main gets a job ID and can keep working while the worker runs. Main can collect the report and text patch without waiting, and the panel shows the status, report and **Stop coding worker**. If Main finishes first, the worker can finish in the background; ask Main to collect it when the report appears. Nothing is applied, committed to the original repository, or pushed. Reopen a different chat branch and opt in again if needed.

This is separate from read-only Scout/Verifier and Teams. One worker uses OpenAI GPT-6 Luna / Medium for up to five minutes. It gets the current checkout's tracked files, including working changes and staged new files, with a fresh local Git baseline for its edits. It does not get the original Git history, ignored or untracked files, symlinks, known private paths, host credentials, or dependency caches. This is not a scan for secrets embedded in ordinary tracked source. Commands use the installed Linux system tools through `/usr/bin/bwrap`, with network disabled, an empty home, and no live checkout mounted. Commands are time- and output-limited; the scratch copy still uses local disk, without a separate filesystem quota. If required isolation, tools, or dependencies are unavailable, it reports a blocker; it never runs on the host instead. Run tests that require unavailable dependencies yourself or in the project's approved environment. Review any returned patch against the current checkout before applying it.

## Agent team

Click the robot trio (**Open Agents**) beside the Main chat send status. On desktop, Team and Sub-agents are on the right; Markdown notes and annotations stay on the left. Fold the **Agents** header to keep its status visible or click the robot trio again to hide the sidebar. Neither stops the team or interrupts Main. Use **Context** to see the brief, latest feedback, and working agreement. The team receives the brief, attachments, and task-specific directions or feedback relayed by Main chat. Ordinary Main chat messages are not forwarded. Role handoffs and task inputs are sent to the configured team model provider.

Ask Main chat to delegate a requirement. It shows the exact brief and attachment names in the conversation; reply **Start team** to send them, or ask for corrections first. To include saved note attachments, say **Send my Markdown note and its attachments to Teams**. The note and files must be saved before you ask; they are copied into the prepared brief, so later note edits are not sent on confirmation.

The vertical **Auto-delegate to Teams** switch beside **Open Agents** is off by default and applies to the current running chat. Turn it on and give Main chat a normal request. Main chat answers questions and handles small changes itself. For a clear implementation request that benefits from several roles and a separate review, it can start Teams without another confirmation and tell you what it handed off. Switching it on does not start a team by itself. Automatic starts do not include attachments or approve applying changes; ask Main chat to prepare a brief for review if you want to send note attachments. With the switch off, Main chat only delegates when you ask and confirm the brief.

The default roster is Architect, Backend, Frontend, and Test Lead. Main and the user own the brief and product decisions. You can configure the optional Product Owner profile without adding that role to a task. To request shaping (reviewed or eligible automatic starts), begin your direct request with the exact line `Include Product Owner for shaping.` and put your requirement on the following lines. The reviewed draft freezes this choice; the note, attachments, and Auto-delegate switch cannot select it. Feedback keeps the task’s choice; a new brief starts with it off. When selected, the read-only Product Owner supplies an ordered plan before design, not instead of verification.

The Architect designs the change. Before either implementer starts, the read-only Test Lead records observable acceptance checks and their expected results. Backend and Frontend take turns editing **one shared Git workspace** from committed HEAD. The Architect reviews the integrated changes in that workspace, then Test Lead waits for Main’s observed checks. No worker has a shell. The defaults are **GPT-6.2 Sol / Medium** for Architect, Test Lead, and optional Product Owner, and **GPT-6 Luna / High** for both implementers. Use a role’s gear to open its floating model and effort picker. Teams uses the same scoped model list as Main chat when you open Teams in a Pi session; if no scope is set, it uses the available catalog. Another gear switches the panel without moving the roster. A rejected selection falls back to that role’s defaults only if the defaults are available and supported; the panel shows the reason. Once the team starts, the gears still open, but settings are read-only so feedback uses the same worker sessions.

Click a pixel pet to read that role’s conversation and tool activity, then click **Main conversation** to go back without closing the sidebar. For a known exact-match `team_edit` failure, the worker gets bounded retries before escalating. Other blockers go directly to Main chat, even with the browser closed. Main chat can investigate and give the role direction within the brief. If architectural review or verification finds an implementation defect, Main chat sends it back to Frontend for a UI-only fix, or to Backend if a backend change is needed. A Backend fix runs through Frontend again. Both paths stay in the same round and workspace, keep the acceptance checklist, and require fresh architectural review and verification. Main can route a follow-up fix without asking you to type **Continue**. It won't repeat a repair to the same implementer on an unchanged candidate, and each review or verification stage allows at most four directions before a new user response. Main reports unresolved blockers and asks only for a decision or action that can unblock the work. No later stage starts while the role is paused.

Teams shows progress, with the round number secondary. Open **Context** for the original brief, the shaping choice, Test Lead’s acceptance checklist with expected results, and (if selected) the Product Owner’s ordered planned changes. The Test Lead card and Context distinguish checks planned, awaiting Main, failed, not run, candidate changed, and verified. Context shows observed details once Main records them; the result view keeps the observations next to the checklist and separate from the patch. Click **Expand context** for a wider view; **Close** or **Esc** returns to the sidebar.

At the verification pause, Main receives the exact candidate worktree and its checklist. Main reviews the worktree before invoking `pi_chat_team` with its verification binding. For a check without a built-in runner, Main can review a candidate `.test.mjs` file and map the check ID to one exact top-level Node test that exercises the expected behavior. The tool does not accept shell commands, extra flags, globs, or submitted results. Project trust and a local confirmation are required. The terminal approval panel shows the workspace, candidate ID, exact executable and arguments, observation, and expected result for each run. Use the arrow keys or Page Up/Page Down to scroll through the details. Press **A** to approve the batch or **Esc** to cancel; **Enter** alone does not approve. In a browser chat, respond in the Pi terminal. Approve only if you trust the candidate and can see that each named test actually tests the requirement: these tests load candidate code as your local user, not in a sandbox. A passing named test proves what its assertions test, not that its assertions cover the entire brief.

The host uses its own dependencies and a reduced environment, and records a pass or fail only for a matching named test that actually ran. The operator does not transcribe or attest results. Unavailable checks, declined approval, missing dependencies, skipped tests, zero selected tests, or an uninterpretable result stay **not run** and block completion. An abandoned pending turn can be reissued once per round without changing the worktree or accepting evidence. The built-in checks still cover Pi Chat’s offline registered-helper Luna/High SDK launch and authenticated HTTP Stop preserving a completed finding. They do not establish live-provider or browser behavior. Other test drivers and checks that need interactive or live services are unsupported unless a reviewed Node test can exercise them within these constraints.

All required observed checks must pass before **⁉️ View team result** or either Apply path is available. The completed handoff includes expected and observed results separately from the static Git patch check. Select a file to inspect its diff; the retained patch is bounded to 256,000 characters, and truncated or unsupported patches cannot be applied automatically. The runner compares candidate paths, modes, and bytes at review, evidence submission, and Apply. Keep dependencies and generated artifacts outside the candidate or clean up temporary artifacts before submitting; ignored files, symlinks, and unreliably comparable or oversized trees block verification. Avoid editing the worktree during checks; this is a bounded comparison, not a process sandbox or filesystem snapshot. Switching branches invalidates the originating Main evidence path.

To request a change, tell Main chat what you want changed. **Back to Main** in **Team result** returns you there. A task can have up to three reviewed rounds, including the initial round; fixes sent back during review do not count as another round. At acceptance or the cap, Main chat compares the result with your original requirement and latest feedback. Choose **✅ Apply team result** in the sidebar and confirm, or type **Apply team result** in Main chat. This applies the same checked patch to a clean checkout at the team's starting commit. Type **Discard team result** in Main chat to leave it unapplied. Both choices finish the task and retain its workspace. Apply does not stage, commit, merge, or push the changes.

After Apply or Discard, the final result and workspace remain inspectable in Teams. Start the next task from Main chat using either a freshly prepared brief and the exact **Start team** confirmation or an eligible auto-delegated request. New tasks start at Round 1 in a distinct workspace with fresh worker conversations; prior workspaces are retained. Only one task can be unresolved at a time. If you applied a result, make the original checkout clean (for example, commit or otherwise clean the applied changes) before another team can start. If preparation fails, resolve the reported issue in Main chat before starting again. Feedback before Apply/Discard continues the current task and uses its remaining reviewed rounds; it is not a new task.

References are shared only through Main’s reviewed delegation flow. Automatic starts do not forward attachments. Large text uploads are saved locally and passed by path. Images require image input to be enabled in Pi.

Closing the browser or reopening with `/chat` does not stop the team while that Pi session is running. **Discard unfinished task** ends active work explicitly and retains its workspace; it does not silently unlock a new task during preparation or apply. Ending or switching the Pi session clears the live role state; the workspace stays under the Pi agent directory. There is no automatic commit, merge, push, or deletion. Remove a workspace with `git worktree remove` after you no longer need it.

## Chat dashboard

Run `pi --dashboard` from your shell. From a running Pi session, `/chat dashboard`
or the logo to the left of the chat title opens the dashboard without losing a chat draft.
On macOS, the logo switches to an existing dashboard tab in Chrome or Safari,
including one opened by another Pi using the same agent directory. If no tab
is found, or tab switching is unavailable, the logo opens a new tab. macOS may
ask for browser Automation permission.
**Dashboard host** appears in the footer of the Pi terminal serving the dashboard
and on that session’s card if it has one. It’s separate from the card’s chat
connection status.
The sidebar groups sessions by their original project directory. Select a
project and hover over its path (or Tab to **Copy project path**) to copy the
exact path for pasting into your terminal. Clones have separate cards with a
**Cloned from** line when their parent session is available.
Filter by
**Name or directory** to narrow the sidebar, cards, and counts. **All sessions**
shows every group; **Needs attention** shows connected chats that are ready for
input or whose last turn stopped. Its status counts still include all matching
chats. **Bookmarks** shows only the chats you’ve bookmarked, grouped by project.
Hover over a session card or use keyboard focus to reveal its top-right bookmark
button (always visible on touch screens). Click it again to remove the bookmark.
Bookmarks stay visible on marked cards and survive dashboard and machine restarts.

On Ubuntu and macOS, hover or tab to a saved chat in the left sidebar to reveal
**Archive** in place of its age (the icon is always visible on touch screens).
Close a running Pi session before archiving it. Archiving moves the transcript
out of the session list into `pi-chat/archive/` under the Pi agent directory
(normally `~/.pi/agent/pi-chat/archive/`). Expand **Archive** under **Views**
to see archived chats, newest first, with their project and archive date. The
section starts collapsed and keeps archived chats out of the Projects list.
Hover over an archived chat or tab to its **Restore** button to return it to
its original project without opening it. If a file already exists there, Pi Chat
leaves both files untouched.

Pi Chat checks for expired archives when interactive Pi starts and hourly while
it runs, even if the dashboard is closed. Once an archive is 30 days old (counted
from when you archived it), Pi Chat moves it to the system Trash. If Pi isn't
running, the next launch catches up. On Ubuntu this uses `gio trash`; if the
system Trash is unavailable, Pi Chat leaves the archive in place and retries
later. Pi Chat never empties the system Trash. To recover a chat once it is in
the OS Trash, recover the archive folder using the OS, then move the `.jsonl`
file to the location recorded in `original-path.txt` without overwriting an
existing file.

Pulsing amber and green dots mark working and ready chats, respectively.
A hollow green ring marks a Pi session still running in Terminal without a connected chat tab.
It pulses amber during a turn but stays in the **Disconnected** count. A filled gray dot
marks a saved session that isn't running. Status updates even when the chat tab is in the background.
Each session card also has a **Pet Stage**: the robot types while working,
celebrates when ready, signals an error, or dozes when disconnected and idle.
A disconnected session still working in Terminal shows the typing robot.
Saved sessions show a still archive box. In **Compact** view, the robot or
archive box sits beside the chat preview. The stage respects your system’s
reduced-motion setting.
The status legend shows **5-hour · N% left** and **Weekly · N% left** when the
local Codex CLI or the CLI bundled with the macOS ChatGPT app reports those quotas.
Each badge appears independently and has a reset countdown in its tooltip when
available. The badges use the account signed into Codex, not Pi's context usage,
and refresh about once a minute.

- **Switch to Terminal** focuses the Pi terminal hosting the dashboard, not
  the terminal for a selected chat. It supports Terminal.app on macOS and Kitty
  on Linux with local remote control enabled.
- **Go to tab** on macOS switches to the existing tab in Chrome or Safari without
  reloading it or discarding its draft. macOS may ask for Automation permission.
  On Linux, install [Pi Chat Tab Switcher](ubuntu-edge-kitty.md#dashboard-tab-switching) in Edge or Chrome for the same behavior.
  On unsupported browsers or when the tab can't be found, select it manually;
  the dashboard never opens a replacement for a connected chat.
- **Reopen chat** asks the running Pi session to open a fresh tab. It does not
  start a second Pi or interrupt an ongoing turn.
- **Stop Pi session** appears when you hover over or tab to an eligible disconnected
  chat in the Projects sidebar. Confirm to quit that Pi session without switching
  terminals or deleting saved history. Work in progress is interrupted. The Pi
  hosting the dashboard must be quit from its own terminal.
- **Resume chat** starts the saved session in its original project via Terminal
  on macOS or in a new tab in the dashboard’s Kitty window on Linux. If terminal
  launch is unavailable, copy the resume command, then run `/chat` in Pi.
- **Fork chat into another directory** appears in place of a saved chat’s
  timestamp in the Projects sidebar when you hover over the time or focus the
  row. Choose a known project or paste an existing absolute directory path.
  On macOS and supported Linux Kitty setups, Pi opens the fork in a new
  terminal session and browser tab without changing the original chat.
- **Verify agent** on a session card starts a fresh reviewer tab on macOS or supported Kitty dashboards. Its display name is `Verify: <chat title>` (branch if untitled). It uses GPT-6.2 Sol at medium effort with only a read-only Git repository tool: no working-chat transcript, global memory, shell, edits, or test execution. It reviews the **current worktree**, not a historical checkout associated with a saved chat. The comparison uses the merge base with local `origin/HEAD`, `main`, or `master`, falling back to `HEAD`; staged, unstaged and non-ignored new files are included. No fetch or checkout is performed.
- **Create new chat** asks you to choose a dashboard project, including the one
  you launched the dashboard from, even if it has no chats yet. It starts a fresh
  Pi there in Terminal on macOS or in a new tab in the dashboard’s Kitty window
  on Linux, then opens the new session’s browser chat. Existing chats and drafts
  are left alone. If terminal launch is unavailable, copy the start command, then
  run `/chat` in Pi.

The dashboard lists saved sessions in Pi's default store and this Pi's custom
store, if any, plus chats advertised by other running Pi instances using the
same agent directory. Reload older Pi instances and reopen their chat pages to
publish the new status and tab locator. The dashboard has its own local server:
`/chat close` closes only the chat tab's connection, but exiting or replacing the
Pi session that opened the dashboard (including `/reload`) closes the dashboard
server too.

## Chat explorer

Click the right-panel icon in the centered chat controls to open the explorer.
To create a session, use **Create new chat** on the dashboard. The explorer groups sessions by
project directory, with forked sessions nested under their Pi parent session
when that parent is available. On a completed assistant reply in a saved live
chat, click the **Branch from here** icon, enter a name, and press **Enter** to
create it (**Esc** to cancel). It inherits the selected reply and earlier
conversation, not later turns. The parent and its draft stay
open. Pi starts a separate Terminal session and browser tab on macOS or on Linux
with Kitty launch configured. If no launcher is available, use the displayed
resume command and run `/chat` there. The subchat marks its starting point and
links to the originating reply in the parent's read-only transcript. Both
sessions still use the same checkout. Dashboard cards remain flat.

Click a project heading to collapse or expand its sessions. Type a session name
or directory to filter the list; matches appear
even in collapsed projects. Use **Collapse all** or **Expand all** to change
every folder. The pin button clears the filter if needed, opens only the current
chat's project folder, and scrolls that chat into view. Unnamed saved sessions
use the first message when available. Click the refresh icon to
pick up newer sessions. Long chat names are clamped to two lines; hover or focus
a name to preview its full text.

Green dots mark sessions with an open `/chat` tab under the same Pi agent setup;
inactive, read-only sessions have no status dot. Only the session attached to
this tab can receive messages here; use the original tab to send to another green chat.
On macOS and [supported Linux Kitty setups](ubuntu-edge-kitty.md), hover or focus a saved live chat’s row and click **🧬** to fork it into a new Pi session and browser tab.
On macOS, open an inactive session and click **Resume in browser**. If Pi is already
running that session with the current extension loaded, it opens a browser tab
from the existing process, so any in-progress turn keeps running. Otherwise it
starts the exact session in a new Terminal window from its original project
directory. Neither path sends a message. If macOS asks for Terminal Automation
permission or Pi asks for project approval, respond in Terminal. Chats already
open in another browser tab are not launched again.

Hover over a yellow session (or tab to its controls) to copy the manual resume
command, including on other platforms. Click **Back to live chat** to pick up
your draft where you left off. The filter searches session labels and directories,
not message bodies.

`/chat link` prints the local link without opening a browser. `/chat close` disconnects
the current browser page. `/reload` reloads extension source changes and disconnects
old pages; finish unsent drafts first, then open a new page.

After installing, use `/reload` in existing sessions to load the extension.
`pi install` adds the local package to Pi settings; it does not publish anything.
Remove it with `pi remove /path/to/pi-chat`.

If you cloned the repository under its former name, you can keep the existing
checkout and Pi installation path. To point Git at the new repository URL, run
`git remote set-url origin https://github.com/TongVu/pi-chat.git` from the checkout.

## What is implemented

- A live chat view of the active branch's user messages and text-bearing assistant
  replies. It excludes thinking and tool calls.
- Native browser text selection, a comment dialog, and multiple annotations with
  edit/remove and batch submission as a normal Pi turn.
- Headings, bold/italic text, lists, blockquotes, links, and code blocks rendered
  locally from Markdown in sent messages, annotation questions, and Pi replies.
- Exact quote offsets validated against server-generated rendered text, plus the
  source response's session entry ID in each submitted annotation.
- Independent browser message and annotation drafts, duplicate-send protection,
  and retry after a busy-agent or connection failure.
- Invalidation on session switches, forks, tree navigation, shutdown, or
  replacement by another `/chat` page.

Selections refer to the **rendered text**, not Markdown punctuation. The server
renders once and derives canonical text with an HTML5 parser; the browser checks
that its DOM text matches before allowing annotations. Quotes can cross formatting,
paragraphs, and code lines without mapping back to Markdown-source offsets.

Raw HTML stays literal, images become selectable descriptions without resource
URLs, and only explicit HTTP(S) links are clickable (in a separate tab). Code is
formatted but not syntax-highlighted. Native selection and the comment field do
not require clipboard access or access to Pi's private transcript selection.

## Privacy and lifetime

- The server binds to `127.0.0.1` on a random port, not the network interface.
- Chat APIs require a random per-window bearer token. The opening
  link carries it in a URL fragment; the page removes the fragment from the address
  bar/history after reading it. Do not share the link.
- Host and Origin checks prevent cross-origin/rebinding requests. No CORS, external
  assets, or third-party services are used by the browser pages. A CSP
  blocks external resources and embedding. Markdown parsing uses local `marked`
  and `parse5` dependencies; no CDN is contacted. Only generated Markdown HTML is
  inserted into the page; original raw HTML and comments are never inserted as
  active markup. Links make no request unless you choose to open them.
- This is a local authenticated capability, not protection against a compromised
  OS, browser, or extension. Response text can contain private data: use a trusted
  browser/profile. `/chat link` lets you choose where to open the local chat.
- A connected `/chat` tab keeps its port open by polling. It checks about every
  second while Pi or Teams is working, every five seconds when idle, and once
  a minute in the background. Returning to the tab checks immediately. Teams details
  refresh when the team changes or you open the panel. The page asks Pi to close
  the port when you leave. If the browser crashes, is suspended, or can't send
  that request, Pi closes the port after 30 minutes without a poll.
- The extension keeps no separate transcript or message drafts on disk; the
  reusable Markdown note is stored locally per Pi session. Closing/reloading the
  page loses unsent drafts and reloading discards the access token. Reopen from Pi.
- Chat mode shows visible user and assistant text and supported user images from
  the active branch, including older messages. It does not show system prompts,
  hidden reasoning, or tool calls/results. The local page fetches each visible
  thumbnail separately with the chat token. Text and images can be sensitive.
- Opening **Chats** lists saved session labels and project directories from Pi's
  local session store and the current session's custom store, if any. The chat
  token also protects these reads. Selecting a saved session reads its last
  persisted branch without modifying the session file or switching Pi's session.
  **Resume in browser** is a separate, authenticated action that only launches
  already-listed sessions. Open `/chat` tabs are detected through local presence
  markers under the Pi agent directory. A private local Unix socket lets a running
  Pi session open its own browser tab. Live markers hold status and a random,
  non-secret loopback tab locator, never a bearer token. The dashboard list omits
  locators. A Linux browser-switch request returns only the selected chat's locator
  for the extension to match; it does not return the chat token. On macOS, the user-triggered **Go to tab** action uses
  the browser's native Automation support to select an exact matching tab; it
  never navigates or reloads that tab.
- The dashboard uses a separate bearer token and shows local session names, first
  message previews, project directories, and statuses. Its API doesn't expose
  full transcripts or accept messages for Pi.
- Selected files are sent to Pi only when you send the message. Pi receives text
  files inline with their names and images as normal image inputs.
- Opening a local chat page does not modify Pi's MCP/browser allowlist or
  authorize browser automation at any additional origin.

## Development

From this repository root:

```sh
npm ci --ignore-scripts --legacy-peer-deps
npm run check
```

The host supplies the Pi peer dependency. `--legacy-peer-deps` avoids downloading
another Pi installation just to run the tests.

Local source helpers use `.ts` so Pi's extension loader can reload them. On this
Pi 1.3.0 / Node.js 26.5.0 setup, native `.mjs` helpers stayed cached across reloads,
leaving old server code paired with new browser assets. Do not change those helpers
back to `.mjs` without verifying same-process reload behavior.

The chat entry point `web/app.js` loads native browser modules from `web/chat/`.
There is no frontend build. When adding a module, list its URL explicitly in
`src/server.ts`. Already-open tabs keep their loaded code. After updating the
checkout, a newly opened tab from an older Pi listener may be missing module
URLs. Finish any unsent drafts, run `/reload` in Pi, then reopen `/chat`.

The native-loader regression test runs automatically inside the managed Pi
environment. Elsewhere, set `PI_EXTENSION_LOADER` to your installed Pi's
`dist/core/extensions/loader.js` to run it; without that path it is explicitly skipped.

Tests cover quote/offset validation, browser composer drafts, real loopback HTTP
requests, authentication/origin/host restrictions, lifecycle
invalidation, duplicate/retry behavior, mocked Pi commands, Markdown rendering,
HTML/link/image safety, and jsdom browser interactions across formatted text,
paragraphs, lists, entities, emoji, and code blocks. They do not prove native
selection or visual layout in a real browser.

To try the real Teams page and runner without calling a model, run
`node docs/mockups/team-setup-preview.mjs` and open the printed loopback URL.
In Main chat send **Start preview task: Show the status and round**. Open **Agents → Context** to follow the fixture's progress. When verification is awaiting, type **Verify preview candidate** to run the fixture’s frozen named Node test. This is offline fixture evidence, not a UI test or a substitute for the live Teams approval gate. Then open **View team result**. Type exactly **Discard team result** in Main chat to try another `Start preview task:` request. The preview uses
simulated workers in a temporary Git repository; sidebar Apply and typed
**Apply team result** affect only that disposable fixture checkout. Apply leaves
the fixture dirty, so discard is the simplest way to demonstrate task B without
cleaning it. The preview does not exercise real Pi Main-chat delegation or apply
changes to your checkout.

### Verification so far

- The installed Pi native extension loader has been used to exercise local chat
  reload and browser-server behavior.
- No model request or browser UI control was used for these checks.
- `npm audit` reported zero vulnerabilities after the Markdown dependencies were installed.
- The user reported a rendered-text failure after `/reload`. A reproduction showed
  native `.mjs` helper caching across reloads; changing local helpers to `.ts` passed
  same-process reload and rendered-text regression checks.
- Live browser acceptance of the reload fix and rendered selection is still needed.
  Other OS browser launchers have not been live-tested.

### Manual acceptance

Run `/chat`. Use Shift+Enter to create a newline and Enter to send. Check that the
reply appears in the same tab. Scroll a long transcript and check that the dots
stay centered, highlight the current turn, and jump to earlier messages. Attach
several text files and screenshots and check that Pi receives all of them. Send an
annotation batch and check that the annotations list clears. Try a narrow browser
window and check that closing the tab disconnects its link. Real keyboard
selection support depends on browser caret browsing.

For the dashboard, open two chats and leave an unsent draft in one. Run
`/chat dashboard`, send from the other chat, and check that its dot pulses and
then turns green. Use **Go to tab** and verify the existing draft is unchanged.
Close that chat tab, then use **Reopen chat** from the dashboard and check that
Pi opens a fresh tab without starting another terminal session.

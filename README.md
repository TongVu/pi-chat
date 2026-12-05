# Pi Chat

Pi Chat is a local browser interface for the [Pi coding agent](https://pi.dev/).
Keep Pi running in your terminal, and use the browser to chat, ask follow-up
questions about specific passages in a reply, and find sessions across projects.

## Install

You’ll need Pi 1.3.0 and Node.js 22.19 or newer. There’s no build step.

```sh
git clone https://github.com/TongVu/pi-chat.git
cd pi-chat
npm ci --omit=dev --ignore-scripts --legacy-peer-deps
pi install "$PWD"
```

To open the **dashboard**, run `pi --dashboard` from the project you want to work
in. To open **browser chat** for a Pi session you already have running, type
`/chat` in that session. If it was running before you installed the extension,
run `/reload` first. Keep the Pi terminal open while you use the browser.

## What you can do

The screenshots below use fictional projects and conversations.

### Find chats by project

Filter sessions by status, bookmark chats, and reopen or resume them from the
Dashboard. Pixel pets reflect each session’s status: they type while Pi works,
celebrate when it’s ready, and doze when the chat is disconnected and idle.

![Dashboard showing six sessions across Trail Atlas and Ember Notes, with status dots beside titles and pixel pets reacting to session status](docs/screenshots/dashboard.png)

### Browse a project’s Git history

Select a project in the Dashboard and click the branch icon beside its name.
The Git graph marks the checked-out branch or detached HEAD. You can browse
local branches and remote-tracking branches already on disk without checking
anything out or fetching. Select a commit to see its changed files, then select
a file for a line-numbered diff or use **Copy path** to copy its repository-relative
path. Merge commits compare against their first parent. Uncommitted changes are
not shown.

Switch to **Worktrees** to search registered checkouts by branch, folder, or path.
Selecting a checkout loads its local changes on demand; nothing is scanned until
selection. Use **Copy worktree diff command** and paste it into your terminal
for Git’s net tracked diff against HEAD (staged and unstaged combined, no
untracked files). The dashboard does not run the command for you.
This view is read-only. **Staged** shows changes from HEAD to the
index, **Unstaged** shows changes from the index to the working tree, and
**Untracked** shows new files. A path changed in both the index and working tree
appears separately in Staged and Unstaged. Select an entry to open its
line-numbered **Patch**. Use **File contents** to read the complete selected
side: the index for Staged, or the working copy for Unstaged and Untracked.
Deletions have a patch but no contents view. Binary, unsafe, unavailable, or
oversized text is not displayed. Text is bounded to 256 KiB and 4,000 lines per
view; patch formatting counts toward the patch limit.

Linux verifies the opened live-file descriptor through procfs. On macOS,
run `npm run build:git-reader` in the trusted Pi Chat installation (not a
worktree being inspected) with current Xcode Command Line Tools. The resulting
native helper verifies that the kernel enforces rooted, no-symlink lookup and
checks descriptor locations before reading. It also refuses cross-device,
multiply linked, or ambiguous paths. It does not take a filesystem snapshot.
Missing helpers, unsupported platforms or kernels, and failed checks leave
live changes metadata-only; index-backed text and deletion patches do not
need the helper. Repository-defined clean filters are disabled for status
inspection; a configured process filter makes inspection unavailable rather
than running its helper.
Worktrees without a supplied purpose have no description; the Dashboard does not
infer or save descriptions.
The active chat worktree (when its launch supplied verified runtime context) is
shown separately from the main checkout. Graph remains committed-history only;
neither view checks out branches or changes Git state.

To run an integrated loopback preview against a disposable Git repository, run
`npm run preview:git`, then open either printed URL in Safari. The first is
project-only; the second carries a scoped linked-chat worktree. The disposable
main checkout is clean. The linked checkout has `local-changes.txt` changed in
both Staged and Unstaged, plus `untracked-preview.txt`; search `TICKET-42` in
Worktrees, select the linked checkout, and verify the categories and distinct
patches and contents. On Linux or after building the macOS reader, use
`npm run preview:git -- --verify-api` to assert and print the three exact scoped
fixture responses before opening the preview. The primary checkout is the
clean-worktree example. The preview also
has long names and diff lines for overflow checks. In Graph, search
`TICKET-42` and switch between Local and Remote-tracking without retyping to see
refs with distinct tips. Click a result or press Enter for a unique match in the
active tab. Ctrl-C stops the dashboard and removes the fixture. Run `npm test`
for the representative API and UI regression checks.

For the combined offline helper-progress and Teams Markdown preview, run
`npm run preview:combined` and open its printed loopback URL. In the page, open
**Agents**, select **Scout** to view a fixture finding after model-side progress
crosses the preview's 250 ms idle interval, then select **Frontend implementer**
to view the Teams Agent transcript. The fixture uses no live provider or project
file access; protected API responses still require the page token. Stop with
Ctrl-C. The focused smoke test is `node --test test/combined-preview.test.mjs`.

### Find an earlier prompt and branch from a reply

Hover over the message dots to preview the prompts you sent. Click a dot or a
prompt in the list to jump back to it. Use **Branch from here** beneath a reply
to start a named subchat with the conversation up to that point, leaving the
original chat unchanged.

![Trail Atlas chat with the prompt list open beside the message dots and the Branch from here tooltip beneath Pi’s reply](docs/screenshots/chat-navigation.png)

### Chat in the browser and ask about a passage

Read Markdown replies and code blocks, and send screenshots or text files.
Type `/` in the composer to find `/model`, `/thinking`, and `/skill` (when skills are available).
The first two open their controls without sending a message. `/skill` opens the skill list; choosing a skill inserts it into your draft.
Label fenced code blocks `js`, `java`, `bash` (or `shell`), or `diff` to highlight them.
To ask about a specific passage, select it and press **Enter** or click **Add annotation**.
You can send several questions together, each with its quote. Keep a checklist or other
reference material in the **Markdown note**, which saves locally without
sending it to Pi. Select text in a reply and click **Add to note** to append it.

On desktop, drag the inner edge of either side panel to resize it, or focus
its divider and use the left and right arrow keys. Widths survive a page refresh.

![Trail Atlas browser chat with a Markdown checklist and a follow-up question quoting a line from Pi’s reply](docs/screenshots/browser-chat.png)

## Teams desktop notifications

In **Agents → Team**, connect the session to the shared notification site, then use **Enable desktop notifications** in that separate window. Browser permission alone
does not opt in; each chat session has an independent choice, which survives reloads
and reopening that session. Disabling one session does not disable another. New
sessions start off. Notifications contain only generic action/result wording. A visible
live chat suppresses alerts; a hidden tab or a visible unrelated saved session can
receive them. A connected, open chat page and running Pi are required. If Pi or the chat
page disconnects, delivery pauses. Reopen `/chat`, then use **Reconnect desktop
notifications** in Team; the same session’s choice is restored without another prompt
when permission is still granted. A fresh session remains off. Background-tab
throttling can delay or miss a notice. There is no Web Push or delivery after the
page/browser closes.

For Safari on macOS, notification APIs require a secure context; loopback is a local
origin. The first Enable gesture requests permission from the shared Pi Chat
notification site; later sessions reuse a grant there and do not prompt again. Safari may
block a popup: allow pop-ups for the chat, then reconnect. A denied prompt must be
changed in Safari **Settings → Websites → Notifications**; also allow Safari in
**System Settings → Notifications**. The intended stable loopback origin is
`http://127.0.0.1:49173`; distinct chat ports use it only for notifications and do not
move chat pages, APIs, or transcripts onto that origin. The permission grant is shared
by sessions, but each session still needs its own explicit Enable. macOS Focus and notification
presentation settings may suppress or defer banners. Do not interpret, migrate, or
remove pre-existing duplicate `127.0.0.1` entries as app consent. Automated browser
stub tests are not native Safari/macOS verification; native delivery has not been
verified here.

## More details

The browser connects to Pi on your own machine. Messages you send still go
through the model provider configured in Pi. Don’t share the local chat link.

See the [Pi Chat guide](docs/guide.md) for usage, platform differences, privacy,
and development checks. For an Ubuntu desktop, follow [Set up Pi Chat with Edge
and Kitty](docs/ubuntu-edge-kitty.md), including a prompt for the setup agent.

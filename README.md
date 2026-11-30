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

Switch to **Worktrees** to see the repository’s registered checkouts and their
paths. This view is read-only. Worktrees without a supplied purpose are labeled
**No description**; the Dashboard does not infer or save descriptions yet. The
active chat worktree (when its launch supplied verified runtime context) is
shown separately from the main checkout. Branch selection changes only the
history being viewed; it never checks out a branch.

To run an integrated loopback preview against a disposable Git repository, run
`npm run preview:git`, then open either printed URL in Safari. The first is
project-only; the second carries a scoped linked-chat worktree. Switch between
the short project and long-named worktree at a fixed viewport width to check that
the toolbar stays right-aligned beside the header. Then narrow through 860px and
700px and verify wrapping and control reachability. In Project Git, scroll either
branch list to check that search and the **Local** and **Remote-tracking** tabs
stay visible. Search `TICKET-42` and switch tabs without retyping to see refs
with distinct tips. Click a result or press Enter for a unique match in the
active tab. Copy the active branch from the icon
beside **Viewing**; copying does not change history. Long paths and diff lines
are included for overflow checks. Ctrl-C stops the dashboard and removes the
fixture. Run `npm test` for the representative API and UI regression checks.

### Find an earlier prompt and branch from a reply

Hover over the message dots to preview the prompts you sent. Click a dot or a
prompt in the list to jump back to it. Use **Branch from here** beneath a reply
to start a named subchat with the conversation up to that point, leaving the
original chat unchanged.

![Trail Atlas chat with the prompt list open beside the message dots and the Branch from here tooltip beneath Pi’s reply](docs/screenshots/chat-navigation.png)

### Chat in the browser and ask about a passage

Read Markdown replies and code blocks, and send screenshots or text files.
Label fenced code blocks `js`, `java`, `bash` (or `shell`), or `diff` to highlight them.
To ask about a specific passage, select it and press **Enter** or click **Add annotation**.
You can send several questions together, each with its quote. Keep a checklist or other
reference material in the **Markdown note**, which saves locally without
sending it to Pi.

On desktop, drag the inner edge of either side panel to resize it, or focus
its divider and use the left and right arrow keys. Widths survive a page refresh.

![Trail Atlas browser chat with a Markdown checklist and a follow-up question quoting a line from Pi’s reply](docs/screenshots/browser-chat.png)

## More details

The browser connects to Pi on your own machine. Messages you send still go
through the model provider configured in Pi. Don’t share the local chat link.

See the [Pi Chat guide](docs/guide.md) for usage, platform differences, privacy,
and development checks. For an Ubuntu desktop, follow [Set up Pi Chat with Edge
and Kitty](docs/ubuntu-edge-kitty.md), including a prompt for the setup agent.

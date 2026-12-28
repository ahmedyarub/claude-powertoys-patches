# Claude Powertoys patches

Patches that add **Powertoys** to Claude Desktop for Windows: browser-like tabs, a session switcher,
side-by-side work, prompt history and search, bookmarks, snippets, a prompt queue, task-list progress with Claude's
own time estimates, a context map, the conversation's topic (ticket, progress, PR), PR check status on tabs, actionable notifications, and more. This repository holds **only the
patches and the patcher**. It contains no code from Claude Desktop.

> Not affiliated with or endorsed by Anthropic. "Claude" and "Claude Desktop" are Anthropic's. The patches are
> modifications for your own copy of the app; using a modified app is at your own risk and subject to Anthropic's
> terms.

- [What is in this repository](#what-is-in-this-repository)
- [How the patches avoid containing Claude Desktop's code](#how-the-patches-avoid-containing-claude-desktops-code)
- [What the patches apply to](#what-the-patches-apply-to)
- [Applying them](#applying-them)
- [What Powertoys adds](#what-powertoys-adds)
- [Every change to the app's own files](#every-change-to-the-apps-own-files)
- [How the package was checked](#how-the-package-was-checked)

## What is in this repository

```
patcher/apply-patches.mjs   the patcher: Node 18+, no dependencies
patches/patches.json        the patch manifest: every file, its hashes and its edits
patches/files/...           files that are entirely new (written for Powertoys), copied in as they are
```

`patches/patches.json` lists 79 files:

- **31 new files** (`"kind": "add"`), all written for Powertoys:
  - `src/vite/build/main/powertoys/0340` … `0362`: the main-process half (settings and stores, the transcript
    reader worker, session status, hotkeys and menus, IPC, system integration, extra windows, notifications
    inbox, restart, the newer features, link previews, the token use dashboard, Venice AI sessions, the mobile
    relay for the Claude Powertoys phone app, the review watch, and the care panels: health, what sessions load,
    and what needs a hand).
  - `powertoys-mobile/mobile-relay-ext.js`: the relay's hot-reloaded half, the phone app's API (sessions,
    transcripts, live events, permission answers and agent questions, which conversation the phone has on screen,
    each session's status for the fleet view, workflow progress, metric alerts, git and PRs, 3D models, search,
    artifacts and scheduled tasks).
  - `src/vite/build/mainView/0003-powertoys-page.js`: the in-page half (tabs, switcher, panels, keys, the
    windows Powertoys draws inside the app), and `0004-powertoys-panels.js`, the health check and the care panels.
  - `scripts/restart-and-continue.mjs`, `scripts/swap-and-launch.mjs`, `scripts/check-syntax.mjs`:
    restarting the app from inside it, then continuing the session.
  - `scripts/powertoys-command.mjs`: asks the running app, from a session, to do what a page action does
    (add the task list to a session, connect every session to Remote Control) or queue a prompt in one.
  - `scripts/test-next-step-notification.mjs`, `test-away-notifications.mjs`, `test-mobile-chat.mjs` and
    `test-mobile-files.mjs`: tests of the next-step buttons on a finished turn's notification, of who is notified
    when, and of the phone app's web chats and file links.
- **46 edits** (`"kind": "edit"`) to the app's own files: the small hooks that call into
  Powertoys, a rewrite of the Windows notification code, the build manifests (the new files, and statement counts), and the
  Electron version in `package.json`.
  They are described one by one [below](#every-change-to-the-apps-own-files).
- **2 deletions** (`"kind": "delete"`): name lists of earlier releases this build no longer uses.

## How the patches avoid containing Claude Desktop's code

New files are Powertoys code and are stored as they are. An edit to one of the app's own files is stored so that
nothing of that file is in the patch. The patcher reconstructs the edited file from **your** copy:

```json
{
  "path": "src/vite/build/mainView/0003-window-manager-vm-bridges.js",
  "kind": "edit",
  "baseSha256": "309b52a1…",  // your copy must hash to this, or nothing is written
  "resultSha256": "adf4c1b1…", // the patched file must hash to this
  "hunks": [
    {
      "at": 744,                // 0-based line where the hunk goes
      "remove": 1,              // how many of your lines it replaces…
      "removeSha256": "7870e9ec…", // …and their hash (never their text)
      "add": [                  // the new lines, as parts:
        [[744, 0, 70], " || powertoysPastedFilePath", [744, 64, 72]]
      ]                         // [line, start, end] copies a range of YOUR line 744 (here its start, then its
                                // "(file)," and line ending); strings are Powertoys text
    }
  ]
}
```

- A changed line keeps its original part **by reference**: a `[line, start, end]` range of your own copy.
- Code that moved inside a file (the notification rewrite reorders some of the app's lines) is also copied by
  reference from your copy, never stored.
- Only text written for Powertoys appears literally.

## What the patches apply to

The patches are for **Claude Desktop 20.3155.2 for Windows**, laid out as the paths in `patches.json` show.
Every edited file is checked by SHA-256, so the patches apply only to byte-identical files and refuse anything
else.

## Applying them

```
node patcher/apply-patches.mjs patches <your-copy> --check   # report only
node patcher/apply-patches.mjs patches <your-copy>           # apply
```

- **Checked before anything is written.** Each edited file must match `baseSha256`, and each hunk's lines must
  match `removeSha256`. A new file must not collide with a different file already there. If anything fails,
  **nothing** is written and the problems are listed.
- **Checked after.** Each patched file must match `resultSha256`.
- **Applying twice is refused.** A second run reports the already-patched files as "not the expected base".
- **New files are listed.** The patched `_manifest.json` files already include the new files.

## What Powertoys adds

Data lives in `%APPDATA%\Claude\powertoys\` (settings, bookmarks, snippets, tabs, notes, the prompt queue,
pastes). Every feature has a switch in the Powertoys settings window (tray menu or the Powertoys menu).

**Tabs and sessions**

- **Tabs in the title bar** for open and pinned conversations, restored at start:
  - **Opening and closing:** × or middle-click closes; right-click pins. Closing the last tab opens a new
    conversation, and deleting a session closes its tab first (then another tab, or a new conversation).
  - **Organizing:** tabs are colored by project (24 colors, distinct among the projects on screen) and can be
    grouped by project (off by default); the strip scrolls sideways when they don't fit. A tab dropped on another takes its place, as in a
    browser.
  - **Moving around:** Ctrl+1…9, Ctrl+Shift+T to reopen in the same position, Ctrl+Shift+PageUp/PageDown to
    move a tab, and close others / to the right / finished.
  - **Drafts:** the New session page keeps its tab when you switch away, until you close it or send the draft
    (then the new session's tab takes over).
- **On each tab:**
  - **A preview on hover:** the last answer as Markdown, with model, effort, context, cost, the reason it
    waits, PR checks, task progress and queued prompts, on its own dark slate-blue card (95% opacity by default).
    The wheel over the tab scrolls it (no scrollbar); it also stays open while the pointer is on it.
  - **The PR's checks** (✓ passed, ● running, ✗ failed). Clicking the mark opens the PR.
  - **A ⏭N badge** for queued prompts.
- **Side by side:** drag a tab onto the conversation to open it side by side. The panes then share one tab
  (⧉N), and a side pane can collapse back into a tab. The split survives a restart, and the status row shows
  shared information once.
- **Ctrl+Tab session switcher** over the open tabs:
  - **Order:** the current session and the previous one first, then those waiting for you (most urgent first),
    then the rest by most recent use.
  - **Per row:** project color, note, why it waits, task progress and PR checks.
- **Why a session waits**, everywhere a waiting session is listed (tray menu, tooltip, tabs, Ctrl+Tab): a
  question, a plan to approve, a permission for a named tool, folder trust, an error, finished, or CI failed.
  Waiting sessions are ordered by urgency, and the tray icon and taskbar show a waiting-count badge.
- **Per-project defaults:** the model and effort new sessions in a project start with.
- **One folder, whatever its slashes:** `E:/x` and `E:\x` are the same project. Local sessions get backslash
  folders when they start and when they are restored (a `claude://` link can give forward slashes), and
  project colors and defaults match either form.
- **Session notes:** one line per session, shown on its tab, in its preview and in Ctrl+Tab.
- **Archiving:** idle finished sessions can be archived after N days (off by default).
- **Profiles:** `--powertoys-profile=<name>` runs the app with its own data folder `%APPDATA%\Claude-<name>`.

**Prompting**

- **Prompt queue:** Alt+Enter queues the prompt in the box. Queued prompts are sent one by one as the session's
  turns end. Sending stops while a question or permission waits for you, or after an error. The queue list (from
  the tab menu or the command palette) takes a prompt back into the box to edit, or removes it.
- **Large pastes:** pasted text over 3,000 characters, or of more than 8 lines, goes in as an attachment (both
  limits are settings). It is saved to a file, so the message stays short; Ctrl+Shift+V pastes the text itself.
- **Link previews:** Slack messages, GitHub PRs and Notion pages linked in a conversation get a card on hover,
  drawn the way each one shows them, in its dark theme, with images. A bare link shows the PR's or page's title,
  still as a link. The card stays open while the pointer is on it, and scrolls with the wheel (no scrollbar). It opens on the
  side of the link with more room, cut to fit, so it never covers the link; a click on it or Esc closes it until
  the pointer leaves the link.
  - **Slack:** the thread's first message and its last replies, through Slack Powertoys (it must be running).
    A link to a reply shows that reply, under a "Reply in X's thread · N replies" line.
  - **GitHub:** the PR's description, labels, checks and state, through `gh`, as whichever of your accounts can
    see the repository.
  - **Notion:** the page's properties and content, through the claude.ai Notion connector, or an integration
    token if you set one.
- **Message times:** hovering a message shows when it was sent, just above it.
- **Copy path with backslashes:** "Copy path" and "Copy absolute path" copy Windows paths as `E:\a\b`.
- **No feedback survey** (on by default): new sessions start with Claude Code's "How is Claude doing?" survey
  off (`CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY=1`), and the page's rating card and its "How is Claude doing this
  session?" bar are hidden.
- **Files outside the session's folders:** the file pane, the Browser pane, the built-in PDF viewer and "Open in
  default app" open any file you pick, read only, with no "Allow Claude to open this file?" dialog (executable
  types and links are still refused). This includes files behind a junction to a drive without a letter
  (`\\?\Volume{…}\`), where Windows' native realpath fails. A file you open in the Browser pane that fails is
  tried again (4 tries), and each failure is logged in `main.log` with the step that refused it. Claude's own
  tools (open in your editor, show in Explorer, send a file, previews it opens) still stay inside the session's
  folders.
- **HTML files open as a preview** in the Files pane, as Markdown does, however they are opened (a setting, on by
  default).
- **Links written from the shell's folder:** a relative link Claude wrote while its shell was in a subfolder
  (`../../models/panel.png` from `slicer\orca\kanji`) opens from the folders the shell was in, most recent first,
  instead of showing "This file is outside the working directory".
- **`../` links that climb out of the session folder:** a link Claude wrote as if from a subfolder
  (`../notes.md` for a file in the session folder itself) opens that file from the session folder instead of
  failing.
- **Folder trust off** (a setting, on by default): every folder counts as trusted, so "Trust this workspace?"
  never comes up. That includes a folder a `claude://code/new?folder=` link opens (for example from Slack): the
  page asks for those every time unless its own flag for skipping trusted folders is on, so Powertoys turns
  that flag on in the page's bootstrap response before the page's scripts run.
- **Keys and pickers:**
  - Snippets with Ctrl+Shift+Space, per project.
  - Alt+Up shows earlier prompts.
  - A list for a slash command's argument while it is typed (a setting, on by default): folders after `/cd ` and
    `/add-dir ` (your projects' folders first, most recent first; a name filters them, a path lists the folders
    inside it), and the values after `/model `, `/effort `, `/output-style ` and any command whose hint names
    them (`/focus [on|off]`, `/color`, `/mcp`, a skill's). Up/Down choose, Tab completes, Enter fills in the
    choice and sends, Esc closes the list. `/rename` is left alone.
  - An icon on each row of the slash menu (a setting, on by default): one per command, and their kind's for
    skills, plugins and MCP servers.
  - Ctrl+Up/Down jumps between prompts, and Ctrl+Home/End goes to the start or end of the conversation.
  - Ctrl+Up in the prompt box takes the queued (unsent) message back to edit, when there is one (a setting, on
    by default).
  - Backspace in an empty prompt box removes its attachments, the last one first, one per press.
  - Ctrl+Enter sends now, interrupting Claude.
  - "Edit message" rewinds to a message and puts it back in the box.

**Finding things**

- **Search and history:** Ctrl+Shift+S searches all sessions, and Ctrl+H shows every message, by day. Both are
  read from Claude Code's transcripts by a worker thread.
- **Command palette** (Ctrl+Shift+P): every Powertoys command, the four you ran most recently first.
- **Bookmarks:** add one from the message right-click menu, and organize them in a bookmark manager.
- **Exporting:** a conversation can be saved as Markdown or HTML, and its edited files opened in your IDE.
- **Token use and estimated cost** per project and session.
- **Token use dashboard** (the tray and Powertoys menus, a tab's context size, or the command palette): any period, filtered by project, session,
  model, tool and main / subagents, measured in tokens, estimated cost or requests. Its warnings each come with
  what an action would have saved: starting fresh where work went out (a commit, push, PR or release) instead of
  carrying a big context into the next task, new sessions after a break instead of messages into an expired
  cache, and the context every new session starts with. Also a timeline, shares, kinds of tokens, a context
  histogram, a weekday × hour heatmap, per-session detail, a sortable table and CSV export.
- **Context size on each tab**, amber past 300k tokens (a setting), estimated (~) right after a compaction. Past it, once a task is done (the last turn
  committed, pushed, opened a PR or made a release, and ended), a notification offers to compact the
  conversation or start fresh (the session writes a handoff summary and a new session starts from it by itself); ❄ marks
  a session idle past its prompt cache, where the next message writes the whole context again.
- **Away summary:** what the sessions did in the last hour or today.

**From ticket to PR**

- **Start from a Notion ticket:** type `ISS-1234` (command palette); a new session in the ticket's project
  fetches the ticket, creates a branch named after it and plans. A ticket prefix maps to a folder in the settings
  file (`ticketProjects`), else the current tab's project is used. Once that mapping is set, only its folders link
  sessions to tickets (in tabs, the topic and the status automation), each to its own prefixes.
- **Fix CI:** a tab's menu offers it when the session's PR checks fail; the session reads the failing checks' logs
  and fixes them.
- **Review comments to answer:** unresolved review comments across your sessions' open PRs, each sent to its
  session with one key, or opened on GitHub.
- **The ticket's status follows its PR:** when a session's PR is marked ready for review, and when it is merged,
  that session moves its Notion ticket to the matching status (settings; the session does it with its own Notion
  tools, only forwards).
- **A ticket by hand:** a tab's menu sets the session's Notion ticket when it was not found by itself.

**Many sessions at once**

- **One prompt to several sessions:** tick the sessions; each gets it now, or when its turn ends.
- **The most urgent session:** Ctrl+Shift+U opens the one that has waited longest for you.
- **A digest of "finished" notifications:** one summary every few minutes instead of one per session.
- **Today's timeline:** when each session worked and when it waited for you.
- **Worktrees:** the app's worktrees with their PR state, uncommitted changes and last use; the merged, clean ones
  can be removed in one go (through the app).
- **Cost and context warnings** (off by default): a notification and a ⚠ on the tab once a session passes a cost
  or a context threshold, with "Compact now".
- **Project instructions:** text added to every new session's system prompt in a project, from a tab's menu.
- **Venice AI sessions:** a V button beside the sidebar's settings button (also "New Venice session in" in the tray
  and Powertoys menus) starts Claude Code in a Windows Terminal tab on Venice AI's models, through a local
  LiteLLM proxy on 127.0.0.1:4100. The proxy holds your key, read from the user variable `VENICE_API_KEY`.
  When the model ends a turn mid-task ("Let me check X" without calling the tool), the session keeps going on its
  own, up to `veniceAutoContinue` times (default 100) per message of yours; it stops when the model asks you
  something or says it is done.
- **`/rename` with no title** names the session from its conversation, as Claude Code's `/rename` does, instead of
  opening the Rename dialog, also when `/rename` was picked from the slash-command list. It works in the prompt box
  being typed in, and also names a session whose Claude Code has just been woken (asked through a side question
  carrying the conversation's end). When it can't, the message says why, with each attempt's reason, and
  `main.log` records it; `powertoys-command.mjs autoRename` does the same from a script.
- **Sessions for other programs:** `newSession` starts a session in a folder and a permission mode (for example
  Slack's "Ask Claude" in Auto mode), sends its first message and answers with its Claude Code session id;
  `selectedSession` answers with the conversation on screen, and `queuePrompt` queues a prompt for a session,
  optionally on another model (`haiku`, `sonnet`, `opus` or a model id) for that one turn (command requests, see
  `scripts/powertoys-command.mjs`). The session is set up like one started in the app (same connectors and
  servers), from the last session the app started.
- **Every session on the phone:** `powertoys-command.mjs connectAllRemoteControl` connects each unarchived
  session that has no Remote Control link yet, one at a time in the background: it wakes the session without a
  prompt, turns Remote Control on as the toolbar switch does, and stops it again the way an app quit does, so the
  session stays unarchived on claude.ai and the Claude app on the phone lists it. Progress is in
  `%APPDATA%\Claude\powertoys\remote-control-sweep.json`. `unarchiveRemoteSessions` unarchives the Remote Control
  sessions the sweep connected.

**Looking after it** (panels in the command palette)

- **Health check:** once after each start, whether every Powertoys feature still finds what it hooks into on the
  page; what is missing is listed, and a session can be started to repair it.
- **What sessions load:** connectors, MCP servers, plugins and skills all add text to every request. New sessions can
  leave out the ones their project doesn't use (`load-profiles.json`). A few rarely used built-in tools load on demand.
  A session keeps the set it started with.
- **Memory:** Windows' committed memory in the status bar, with a warning before it runs out (Windows then ends
  programs without a word); idle sessions can be paused.
- **MCP servers that failed**, each with its reason and a reconnect; for one that runs in Docker inside WSL, WSL is
  started first.
- **Blocked actions:** steps auto mode or a safety check refused, and files Windows Application Control blocked.
- **Loose ends:** uncommitted changes, unpushed commits and draft PRs across your sessions' projects.
- **Model comparison:** one prompt on two models, each in its own worktree from the same commit.
- **Timed prompts:** a queued prompt can wait for a time, or for the 5-hour limit to reset.

**Progress**

- **The task list for every session:** the app gives a session its task list (its plan tool, with the wrap-up
  box at the end of a turn) only when its server flags allow it at the session's start, so some sessions have
  none and Claude cannot make one. Powertoys asks for it for every new session (a setting, on by default), and
  a tab's menu adds it to a session that started without it, from its next message.
- **Task lists:** under a session's task list (its plan or TodoWrite list), a progress bar and an estimate, for
  example "3 of 7 done · ~25 min left · done ≈ 21:10 · ~1 h in all":
  - **How it's estimated:** by Claude itself. The plan tool takes an estimate in minutes for each step (a
    setting, on by default), and a step without one counts as the average of those with one. A step running
    past its estimate pushes the finish time back.
  - **Each step's time:** beside every step, "4 min (est. 5 min)" once done, "3 min of ~5 min" while in
    progress, "~10 min" still to come.
  - **The bar follows time, not steps:** it fills by the time spent against the time spent plus the time left.
  - **Estimates that learn:** when a step ends, the plan tool tells Claude how long it really took. Far off
    (over twice, or under half, the estimate), Claude is asked to keep a note in its memory. Real times are kept
    in `estimates.json`, and once there are enough, new sessions are told how far past estimates were off.
  - **Re-estimating:** the ↻ button asks Claude to send the plan again with new estimates.
  - The tab preview and Ctrl+Tab show the short form, "☑ 3/7 · done ≈ 21:10".
- **Permission mode in the status row:** shown where the app itself leaves it in the Add (+) menu only; a click opens
  the app's own mode list.
- **Conversation topic:** a chip in the status row with what the session is about, read from its transcript: the
  Notion ticket it works on (title, status, link), implementation and testing progress, and its PR.

**Context map**

- **Where the context went:** click "k context" in the status bar, or use a tab's menu or the command palette.
  - **How full it is:** for example "466k of 1M (47%), compacted 3×".
  - **What fills it now:** a bar split into the system prompt, tool definitions (per MCP server), instructions
    (CLAUDE.md, memory), your messages, Claude's text, thinking, tool calls, tool results, attached files,
    reminders, compaction summaries and images.
- **How it got there:** a stacked chart over every request, with compactions and your messages marked. Hovering
  shows the size, the message it came after and what dominated; clicking goes to that message.
- **Three lists**, each row going to its message:
  - the biggest things in the context now, added up by kind (for example "Call: Write ×12" or "Result of Bash";
    click a kind to see its biggest items) or one by one;
  - the biggest jumps between requests, with their cause (a file read, a command's output, tool definitions
    loaded);
  - what each of your messages added.
- **Exact and estimated:** the totals come from each response's usage and are exact. Each kind's share is
  estimated from its text and scaled to match.

**App and system**

- **Actionable Windows notifications:** permission notifications have the in-app card's buttons, and question
  notifications have a button per option plus a reply box. A finished turn whose next-step box asks something shows
  that question with the box's buttons: a reply is sent as your message without opening the app; an app action
  (commit, create PR) opens the session, and so does a button whose question was already answered or replaced. They
  follow Windows' notification settings, and can stay on screen.
- **Notified only where you are:** an open session counts as seen only while someone uses the mouse or keyboard, so a
  permission request nobody looks at still notifies. The phone is notified only while nobody is at the PC: after 10
  minutes without input (a setting; 0 = always), or one minute after the PC is locked.
- **Notification inbox:** replays the buttons of notifications you missed.
- **Mark everything as read:** in a session's right-click menu in the sidebar and in the tray menu: every session
  is marked read in the sidebar, the replies Powertoys counts as new are seen, and the inbox's notifications are read.
- **Notifications after a restart:** only the ones that were on screen before it come back.
- **Hotkeys:** Win+Alt+C opens the sessions waiting for you, and Win+Alt+N starts a new session in a recent
  folder.
- **Tray icon:** one click shows the app (or the session waiting for you), instead of the quick-entry box.
- **Startup and windows:**
  - The most recent conversation opens at launch.
  - Tray-only mode.
  - Extra windows behave like the main one.
  - `claude://` links and the start-with-Windows entry are pointed back at this build each time it starts, so a
    Store copy that is still installed can't take them over.
  - If the Store copy was started first and holds the single-instance lock (opened from Start search just
    before the sign-in entry started this build), this build takes over from it instead of quitting.
- **Restarts:** "Restart and continue here" restarts the app and continues the session.
  `restart-and-continue.mjs --update <git ref>` brings in a new release that needs a full build: once the app
  has quit it fast-forwards the project folder, installs the packages, rebuilds and starts again, going
  back to the previous commit if a step or the start fails.
  Sessions that were in the middle of a turn, or waiting on a background shell, monitor or agent of their own
  (the restart ends it), are continued after the restart, and the waiting-for-you question doesn't block it.
  Sessions that only had Remote Control on, queued messages or a loop are left alone.
  The session that asked for the restart is continued by its own message, not first by the app's "The app was
  quit while you were working".
- **One /compact at a time:** a `/compact` for a conversation that already has one queued or running is refused
  until the first one ends: yours gets an error the page shows, and the app's own (the "compact now"
  notification, the dashboard, the prompt queue) is not sent.
- **The queue shows only what is queued:** a slash command the app runs at once (`/remote-control`, also during
  a turn) and messages already sent no longer show as queued, or come back after a restart. Remove and Clear all
  take such a command out of the queue too.
- **Plan usage:** the status bar shows the 5-hour and weekly limits, and a model's own weekly limit (such as
  "Fable week") beside them. The page's "Approaching … limit" cards are hidden (a setting, on by default); the
  card shown once a limit is reached stays.
- **MCP servers view:** shows the real path of `.claude.json` instead of `~/.claude.json`.
- **Running commands:** a running Bash or PowerShell call gets a "Show command" toggle (closed) with the command
  and, one level further, a "Show output" toggle (closed) with the last 200 lines of its output so far, refreshed
  every second while open. Nothing is read until the output is opened, and then only its end, so a command that
  writes a lot stays cheap (a setting, on by default). The output is highlighted: errors, warnings, successes and
  command echoes by line ("0 failed, 12 passed" is a success), stack frames and timestamps dimmed, log levels,
  URLs and file:line references marked; the note counts the shown errors and warnings. A finished command's own
  card is highlighted the same way when opened (a setting, on by default). "⛶ Full screen", beside a running
  command's output or under a finished command's card, covers the window with the output (its last 5,000 lines)
  under a bar that says where it stands: Running with the time so far (also "in the background" once Claude Code
  has moved it there), then Finished, Failed with the exit code, or Stopped, with how long it took. It stays open
  across the end; Esc closes it.
- **Look:**
  - Declutter switches.
  - Conversation text size, font and full width.
  - Right-to-left text per paragraph.
  - Sidebar auto-hide while the window is maximized, with projects collapsed at start.
  - Your own CSS and JS mods (`powertoys\mods\`).
- **Cowork:** its background service can be switched off, its VM image moved, and it can run without the Store
  install.
- **Network watchdog:** the app restarts when its network service dies, once no session is working.
- **Background git fetches** use your own SSH program (`core.sshCommand`).

## Every change to the app's own files

Each hook is marked `Local change` in the patched code.

| File (under `src/vite/build/`) | Lines | What it does |
|---|---|---|
| `main/app/0266-session-notifications.js` | +138 −12 | Builds Windows notifications here instead of through Electron, so they can carry the in-app card's buttons (Allow once, Always allow …, Deny; a button per question option, a reply box, Skip, Submit). Can keep them on screen, respects Windows' settings, records them in the Powertoys inbox, and holds "finished" ones for the digest. After a restart, shows only the notifications that were on screen before it. |
| `main/0267-build-permission-description.js` | +405 −44 | The rest of the notification code above, where this release moved it: the permission and question layouts, the per-session mute, and what the card buttons send back; the next-step box's buttons on a finished turn's notification. |
| `ccd-local-session-manager/0033-ccd.js` | +4 −1 | A saved queue restored at launch drops the messages the transcript shows as already sent, also after a clean exit. |
| `ccd-local-session-manager/0041-ccd.js` | +66 −15 | A slash command the app handles itself (`/remote-control`) no longer stays "queued" in the page, whether or not a turn is running, and its id is kept for the next row. A second `/compact` for the conversation while one is queued or running is refused (see below). |
| `ccd-local-session-manager/0042-local-session-manager.js` | +8 | Remove / Clear all on such a command take it out of the page's queue instead of answering "too late". |
| `ccd-local-session-manager/0014-ccd.js` | +2 | Reports Claude Code’s “compacting” status, so a new `/compact` is refused while it compacts. |
| `ccd-local-session-manager/0084-local-session-manager.js` | +15 −1 | That command's echo uses the id the page sent it under, once; the saved queue is written when a queued message goes to Claude Code; a new title goes on the session's Powertoys tab too. A `/compact` is followed from queued to running to ended. |
| `ccd-local-session-manager/0062-local-session-manager.js` | +2 | A restored local session's folders get backslashes (moved here from the session manager). |
| `ccd-local-session-manager/0052-ccd.js` | +4 | At quit, the session a Powertoys restart continues is not marked for the app's own resume (moved here from the session manager). |
| `ccd-local-session-manager/0020-ccd.js` | +2 | Powertoys' additions to a session's environment (no feedback survey). |
| `ccd-local-session-manager/0018-ccd.js` | +5 | A Venice session uses the local proxy's key instead of asking to sign in. |
| `claude-json-workspace-trust-config.js` | +8 | Folder trust off: the trust lookups count every folder as trusted while the Powertoys setting is on. |
| `ccd-local-session-manager/0015-ccd.js` | +1 | A later connector update from the page keeps to what the session loads. |
| `ccd-local-session-manager/0019-ccd.js` | +14 −2 | Leaves the plugins, servers and skills a project doesn't use out of a new session, and loads some built-in tools on demand. |
| `ccd-local-session-manager/0056-ccd.js` | +2 | What a session loads is part of the check that hands it a process started ahead of time. |
| `ccd-start-errors-turn-plan.js` | +25 −3 | Keeps the next-step box's question and buttons with the turn, for its notification. The plan tool takes an estimate in minutes per step, its description asks for them when the setting is on, and its answer reports how long finished steps really took. |
| `ccd-session-runtime-core/0001-side-question.js` | +67 −1 | Files outside the session's folders, read only: Powertoys' pastes folder, and any file you view in the file pane, the PDF viewer or open in its default app; a relative link opens from the folders Claude's shell was in; `../` links that climb out of the session folder open from inside it. |
| `ccd-local-sessions-api/0002-local-sessions-api-core.js` | +26 −38 | What a new session loads. Per-project model and effort defaults for a session you start, the task list when the Powertoys setting is on, the last start request kept for `newSession`, and a deleted session's tab closed first. The PDF viewer and "Open in default app" resolve files outside the session's folders, and "Open in default app" opens without its consent dialog. |
| `preview-launch-api/0001-create-launch-api.js` | +81 −3 | A file you open in the Browser pane that fails is tried again and logged; a path through a junction to a drive without a letter falls back to Node's JavaScript realpath (your opens only). |
| `main/0336-name-on-mapped-drive.js` | +14 | The pinned tab of such a file loads through the same fallback. |
| `git-worktree-manager/0003-create-worktree.js` | +20 −1 | Background fetches keep your global `core.sshCommand` (with batch mode) instead of replacing it, and the fetch that uses it. |
| `index.pre/0024-hidden-test-launch.js` | +10 | `--powertoys-profile=<name>`: a separate data folder (sign-in, sessions, settings, single-instance lock). |
| `main/0399-get-mcp-config-with-init.js` | +2 | Leaves Ctrl+Tab to the Powertoys switcher while it is on. |
| `main/0422-violin-fret.js` | +9 −9 | Powertoys gets the page's session start call (for `newSession`). |
| `main/import/0432-import-sign-in.js` | +3 −1 | "Open at login" starts this build (it has no Squirrel stub). |
| `main/app/0433-main-window-squirrel.js` | +11 −7 | Extra windows reuse the code window's setup; the most recent conversation opens at launch. |
| `main/0434-skerry-burdock.js` | +102 −1 | Starts Powertoys during launch, right after the tray. When a Store copy of Claude holds the single-instance lock, closes it and takes the lock. While an in-app update rebuilds the app, a start from Start, the taskbar or a notification says so and quits, so the build can replace the app folder. |
| `main/0435-client-certificate.js` | +11 −4 | The tray menu refreshes when its submenus (snippets, bookmarks) change; the Powertoys badge and tooltip stay on the icon when it is redrawn or recreated; one click opens the first waiting session, else shows the app. |
| `main/app/0409-help-menu-logs-handoff.js` | +3 | The Powertoys menu, and the tray's waiting sessions, snippets, bookmarks and switches. |
| `ccd-host-core/0007-part.js` | +2 | Lets Powertoys send the sidebar's own commands (Mark everything as read marks each session read through them) and read their results. |
| `main/0273-cli-bundle.js` | +6 | Calls the network watchdog when the network service dies. |
| `main/settings/0263-supported-features.js` | +7 −1 | "Cowork without the Store install": skips only the install-type check. |
| `main/0373-vm-diagnostics.js`, `main/vm/0374-vm-heartbeat-keepalive.js` | +4, +4 | Doesn't start the Cowork service when Powertoys has it switched off. |
| `main/0315-custom-3p.js` | +5 | The Cowork VM image can live in another folder. |
| `main/windows/0282-session-handoff-activity.js` | +2 −1 | Folders removed from the recent lists stay out of the jump list. |
| `main/0426-main-view.js` | +17 −1 | Extra windows get local session events too. A finished turn's notification gets its next-step question and buttons. |
| `mainView/0003-window-manager-vm-bridges.js` | +1 −1 | A large paste saved by Powertoys reports its file path, so the composer attaches it. |
| `main/_manifest.json`, `mainView/_manifest.json` | | List the new files, so they are part of the app. |
| `ccd-host-core/_manifest.json`, `git-worktree-manager/_manifest.json`, `index.pre/_manifest.json`, `preview-launch-api/_manifest.json` | +1 −1 each | The statement count of the fragment that holds a hook. |
| `../../package.json`, `../../package-lock.json` | +1 −1, +4 −4 | Electron 45.8.2, which Claude Desktop 20.3155.2 needs. |

## How the package was checked

Before publishing:

1. **Applied to unmodified files, the package reproduces the Powertoys build byte for byte.** Every edited
   file's result hash matches.
2. **No line of the package repeats a line of the app (40 characters or more).** The remaining matches are
   everyday calls into the app's own API, which Powertoys has to name to work with it. For example:
   - `if (!mainWindow || mainWindow.isDestroyed()) {`
   - `backgroundColor: getWindowBackgroundColor(),`
   - `await new Promise((resolve) => setTimeout(resolve, 1000));`
3. **Applying it twice is refused**, as is applying it to any other files.

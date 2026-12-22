
// ---------------------------------------------------------------------------------------------
// Powertoys (local addition): the ticket-to-PR flow and keeping many sessions in hand.
//
// - Start from a ticket: a new session in the ticket's project, told to fetch the ticket and branch.
// - Fix CI, review comments, ticket status: prompts queued to the session that owns the PR (they go
//   when it is idle, through the prompt queue). Ticket status follows the PR by itself: ready for
//   review -> ticketStatusOnReady, merged -> ticketStatusOnMerged (the session moves it, with its
//   Notion tools; Powertoys has no Notion access of its own).
// - Broadcast, most urgent session, a digest of "finished" notifications, the day's timeline,
//   worktrees, cost and context warnings, per-project instructions.
// ---------------------------------------------------------------------------------------------

/** Queues `text` for a session and sends it at once when the session is idle. */
function powertoysQueuePrompt(sessionId, text, why) {
  powertoysQueueChange(sessionId, "add", text);
  powertoysSendQueued(sessionId, why).catch((caught) => powertoysWarn(`queue: sending to ${sessionId} failed: ${caught.message}`));
}

// --- One /compact at a time per conversation ------------------------------------------------------------
// A second /compact sent while one is queued or running only compacts the summary again. Every /compact
// the app accepts (typed, queued in the prompt, "Compact now" anywhere, the app's own context recovery) goes
// through the session manager's send, which reports it here with its message uuid (powertoysCompactAccepted).
// It is queued until the CLI starts it (command lifecycle "started"), then running until its turn ends or the CLI
// reports "completed" (or "cancelled", "refused", "discarded"), or until the app withdraws or drops it from its queue
// (Remove, Clear all). The CLI's own "compacting" status (automatic compaction too) also counts as running.
// While any of that holds, a new /compact for that conversation is refused: by the send (an error the page
// shows, or "not delivered" for the app's own sends), and by Powertoys' prompt queue when one is added there.
const powertoysCompacts = new Map(); // sessionId -> Map(uuid -> { state: "queued" | "running", since })
const powertoysCompactingNow = new Map(); // sessionId -> since, while the CLI's status is "compacting"
const powertoysIsCompactText = (text) => /^\/compact(\s|$)/i.test(String(text ?? "").trim());
const powertoysAgo = (since) => `${Math.round((Date.now() - since) / 1000)}s`;
/**
 * Why a new /compact for the session would be a second one, or null. Powertoys' prompt queue counts too,
 * except while Powertoys is sending its first item (that is the /compact being sent).
 */
function powertoysCompactBusy(sessionId) {
  for (let [uuid, entry] of powertoysCompacts.get(sessionId) ?? []) {
    return `${entry.state} (${uuid}, for ${powertoysAgo(entry.since)})`;
  }
  if (powertoysCompactingNow.has(sessionId)) {
    return `running (Claude Code is compacting, for ${powertoysAgo(powertoysCompactingNow.get(sessionId))})`;
  }
  if (!powertoysQueueSending.has(sessionId)) {
    let queued = (powertoysPromptQueue()[sessionId] ?? []).find((item) => powertoysIsCompactText(item.text));
    if (queued) {
      return `queued in Powertoys' prompt queue (item ${queued.id}, for ${powertoysAgo(queued.at)})`;
    }
  }
  return null;
}
const POWERTOYS_SECOND_COMPACT = "This conversation already has a /compact queued or running. Wait until it has finished, or remove it from the queue first.";
/** Called by the session manager's send before it takes a message: the refusal of a second /compact, or null. */
function powertoysCompactRefusal(sessionId, text, how) {
  if (!powertoysIsCompactText(text)) {
    return null;
  }
  let busy = powertoysCompactBusy(sessionId);
  if (!busy) {
    return null;
  }
  powertoysLog(`compact: refused a second /compact for ${sessionId} (${how}): one is ${busy}`);
  return POWERTOYS_SECOND_COMPACT;
}
function powertoysCompactAccepted(sessionId, uuid, how) {
  if (!uuid) {
    powertoysWarn(`compact: a /compact for ${sessionId} was accepted without a message id; it cannot be followed`);
    return;
  }
  let entries = powertoysCompacts.get(sessionId) ?? new Map();
  entries.set(uuid, { state: "queued", since: Date.now() });
  powertoysCompacts.set(sessionId, entries);
  powertoysLog(`compact: ${sessionId} /compact ${uuid} accepted (${how}); queued until Claude Code starts it`);
}
function powertoysCompactEnded(sessionId, uuid, why) {
  let entries = powertoysCompacts.get(sessionId);
  let entry = entries?.get(uuid);
  if (!entry) {
    return;
  }
  entries.delete(uuid);
  if (!entries.size) {
    powertoysCompacts.delete(sessionId);
  }
  powertoysLog(`compact: ${sessionId} /compact ${uuid} ${why} (was ${entry.state} for ${powertoysAgo(entry.since)}); a new /compact is allowed again`);
}
/** The CLI's command lifecycle for a message (queued, started, completed, cancelled, refused, discarded). */
function powertoysCompactLifecycle(sessionId, uuid, state) {
  let entry = powertoysCompacts.get(sessionId)?.get(uuid);
  if (!entry) {
    return;
  }
  if (state === "started") {
    powertoysLog(`compact: ${sessionId} /compact ${uuid} started (was queued for ${powertoysAgo(entry.since)})`);
    entry.state = "running";
    entry.since = Date.now();
  } else if (state === "completed" || state === "cancelled" || state === "refused" || state === "discarded") {
    powertoysCompactEnded(sessionId, uuid, state);
  } else {
    powertoysLog(`compact: ${sessionId} /compact ${uuid} lifecycle ${state}`);
  }
}
/** The CLI's status frames: "compacting" while it compacts (a /compact or an automatic one), then null. */
function powertoysCompactStatus(sessionId, status, result) {
  if (status === "compacting" && !powertoysCompactingNow.has(sessionId)) {
    powertoysCompactingNow.set(sessionId, Date.now());
    powertoysLog(`compact: ${sessionId} Claude Code is compacting`);
  } else if (status !== "compacting" && powertoysCompactingNow.has(sessionId)) {
    powertoysLog(`compact: ${sessionId} Claude Code finished compacting after ${powertoysAgo(powertoysCompactingNow.get(sessionId))} (${result ?? "no result reported"})`);
    powertoysCompactingNow.delete(sessionId);
  }
}
/** A /compact the app took back from its queue (Remove, Clear all, a stop) or dropped unsent. */
function powertoysCompactWithdrawn(sessionId, uuids, why) {
  for (let uuid of uuids ?? []) {
    powertoysCompactEnded(sessionId, uuid, why);
  }
}
onClaudeCodeSessionManagerLoaded((manager) => {
  manager.on("event", (event) => {
    if (event?.type === "held_input_withdrawn" && powertoysCompacts.has(event.sessionId)) {
      powertoysCompactWithdrawn(event.sessionId, event.withdrawnUuids, "withdrawn from the queue");
    } else if (event?.type === "deleted" && event.sessionId) {
      powertoysCompacts.delete(event.sessionId);
      powertoysCompactingNow.delete(event.sessionId);
    }
  });
  // A compaction does not outlive its turn: what still shows as running when the turn ends is over. This is how a
  // /compact usually ends: Claude Code 2.1.317 reports "started" for it but no "completed" (seen 2026-11-09).
  manager.on("queryCompleted", (sessionId) => {
    if (powertoysCompactingNow.has(sessionId)) {
      powertoysLog(`compact: ${sessionId} turn ended while Claude Code was still marked compacting; no longer counted`);
      powertoysCompactingNow.delete(sessionId);
    }
    for (let [uuid, entry] of powertoysCompacts.get(sessionId) ?? []) {
      if (entry.state === "running") {
        powertoysCompactEnded(sessionId, uuid, "ended with its turn");
      }
    }
  });
  manager.on("sendsDroppedUnsent", (sessionId, uuids, reason) => {
    if (powertoysCompacts.has(sessionId)) {
      powertoysCompactWithdrawn(sessionId, uuids, `dropped unsent (${reason})`);
    }
  });
});
Object.defineProperty(exports, "powertoysCompactRefusal", { enumerable: true, get: () => powertoysCompactRefusal });
Object.defineProperty(exports, "powertoysCompactAccepted", { enumerable: true, get: () => powertoysCompactAccepted });
Object.defineProperty(exports, "powertoysCompactEnded", { enumerable: true, get: () => powertoysCompactEnded });
Object.defineProperty(exports, "powertoysCompactLifecycle", { enumerable: true, get: () => powertoysCompactLifecycle });
Object.defineProperty(exports, "powertoysCompactStatus", { enumerable: true, get: () => powertoysCompactStatus });
/** Runs a command and resolves its stdout (rejects with stderr). */
function powertoysExec(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    require("node:child_process").execFile(
      command,
      args,
      { windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 60000, ...options },
      (error, stdout, stderr) => (error ? reject(Error(String(stderr || error.message).trim().slice(0, 500))) : resolve(String(stdout))),
    );
  });
}
/** The sessions bound to a PR ("owner/repo#123"). */
function powertoysSessionsOfPr(repo, number) {
  return [...powertoysSessionViews.values()].filter((view) =>
    (view.prs ?? []).some((pr) => !pr.dismissed && String(pr.repo).toLowerCase() === String(repo).toLowerCase() && String(pr.prNumber) === String(number)),
  );
}
async function powertoysTicketOf(sessionId) {
  let view = powertoysSessionViews.get(sessionId);
  let record = powertoysSessionManager()?.sessions.get(sessionId);
  let cliSessionId = record?.cliSessionId ?? record?.unarchivedCliSessionId;
  let topic = cliSessionId ? await powertoysTranscripts("topic", { cliSessionId }).catch(() => null) : null;
  return powertoysPickTicket(topic, view ? powertoysSessionTitle(view) : "", view);
}

// --- New sessions started from outside the page (Slack Powertoys' newSession, Start from ticket) ---------
// A session the page starts carries what the page knows (connectors, MCP servers, model, effort, the tools
// it allows). The last start request the page sent is kept per folder (LocalSessions.start, see
// ccd-local-sessions-api), and a new session started here is that request with its own folder, prompt and
// permission mode, through the same start call, so it is set up as one started in the app.
const POWERTOYS_PERMISSION_MODES = ["default", "acceptEdits", "plan", "auto", "bypassPermissions", "dontAsk"];
const POWERTOYS_START_ONLY_FIELDS = ["message", "sessionId", "title", "typedText", "editedDraftText", "attachments", "images", "pastes", "messageUuid", "sessionMentions", "scheduledTaskId", "scheduledTaskManualStart", "sourceBranch", "branchHint"];
const powertoysStartTemplates = new Map(); // folder (lower case) or "" -> { request, start }
function powertoysNoteStartRequest(request, start) {
  // A local start can carry a remoteTarget too ({ kind: "local" }); only SSH and WSL ones are remote.
  let remote = request?.sshConfig || toSshConnectionConfig(request?.remoteTarget) || toWslConnectionConfig(request?.remoteTarget);
  if (!request || typeof request !== "object" || request.powertoysStarted || request.scheduledTaskId || remote) {
    return;
  }
  if (!powertoysStartTemplates.has(powertoysWindowsPath(String(request.cwd ?? "")).toLowerCase())) {
    powertoysLog(`new sessions: keeping the page's start request for ${request.cwd} (${Object.keys(request).length} fields)`);
  }
  let template = { ...request };
  for (let field of POWERTOYS_START_ONLY_FIELDS) {
    delete template[field];
  }
  let entry = { request: template, start };
  powertoysStartTemplates.set(powertoysWindowsPath(String(request.cwd ?? "")).toLowerCase(), entry);
  powertoysStartTemplates.set("", entry);
  powertoysSaveStartTemplates(start);
}
/**
 * Kept on disk too (start-templates.json), so other programs can start sessions right after a restart, before the
 * page has started one; anything named like a credential is left out, at every depth.
 */
const POWERTOYS_SECRET_KEY = /token|secret|auth|header|password|cookie|key$/i;
function powertoysWithoutSecrets(value) {
  if (Array.isArray(value)) {
    return value.map(powertoysWithoutSecrets);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).filter(([key]) => !POWERTOYS_SECRET_KEY.test(key)).map(([key, inner]) => [key, powertoysWithoutSecrets(inner)]));
  }
  return value;
}
let powertoysStartFunction = null; // the page's LocalSessions.start, once it has been called
function powertoysSaveStartTemplates(start) {
  powertoysStartFunction = start;
  let saved = Object.fromEntries([...powertoysStartTemplates].map(([folder, entry]) => [folder, powertoysWithoutSecrets(entry.request)]));
  powertoysWriteJson("start-templates.json", saved);
}
/** A template kept from an earlier run, started through the page's start call (available once the page has loaded). */
function powertoysSavedStartTemplate(folder) {
  let saved = powertoysReadJson("start-templates.json", {});
  let request = saved[folder] ?? saved[""];
  let start = powertoysStartFunction ?? powertoysLocalSessionsStart;
  return request && start ? { request, start } : null;
}
let powertoysLocalSessionsStart = null; // set by ccd-local-sessions-api when the page's API is created
function powertoysNoteLocalSessionsApi(start) {
  powertoysLocalSessionsStart = start;
}
Object.defineProperty(exports, "powertoysNoteLocalSessionsApi", { enumerable: true, get: () => powertoysNoteLocalSessionsApi });
Object.defineProperty(exports, "powertoysNoteStartRequest", { enumerable: true, get: () => powertoysNoteStartRequest });
/** { folder, text, permissionMode?, venice?, worktree?, title? } -> { sessionId, cliSessionId, cwd }: a new Code session that has been sent `text`
 * (on Venice AI through the local proxy when venice is true). */
async function powertoysNewSession({ folder, text, permissionMode, venice, worktree, title, model, effort } = {}) {
  let cwd = powertoysWindowsPath(String(folder ?? "").trim());
  let prompt = String(text ?? "").trim();
  if (!/^(?:[A-Za-z]:\\|\\\\)/.test(cwd) || !powertoysFs.existsSync(cwd)) {
    throw Error(`Not a folder on this computer: ${folder}`);
  }
  if (!prompt) {
    throw Error("A new session needs a first message (text)");
  }
  if (permissionMode !== undefined && !POWERTOYS_PERMISSION_MODES.includes(permissionMode)) {
    throw Error(`Unknown permission mode "${permissionMode}" (one of ${POWERTOYS_PERMISSION_MODES.join(", ")})`);
  }
  let template = powertoysStartTemplates.get(cwd.toLowerCase()) ?? powertoysStartTemplates.get("") ?? powertoysSavedStartTemplate(cwd.toLowerCase());
  if (!template) {
    throw Error("No session has been started in Claude Desktop since it started, so there are no settings to start one with");
  }
  let sessionId = `local_${require("node:crypto").randomUUID()}`;
  let request = { ...template.request, cwd, message: prompt, sessionId, powertoysStarted: true, ...(permissionMode && { permissionMode }) };
  if (typeof worktree === "boolean") {
    request.useWorktree = worktree;
  }
  if (typeof model === "string" && model) {
    request.model = model;
  }
  if (typeof effort === "string" && effort) {
    request.effort = effort;
  }
  if (typeof title === "string" && title.trim()) {
    request.title = title.trim();
  }
  if (venice === true) {
    await powertoysVeniceProxyReady();
    powertoysMarkVeniceSession(sessionId);
    request.model = powertoysSetting("veniceModel");
    request.fastMode = false;
    // Auto mode's classifier would run on the Venice model too; a Venice session asks unless told otherwise.
    if (!permissionMode) {
      request.permissionMode = "default";
    }
  }
  powertoysLog(`new ${venice === true ? "Venice " : ""}session ${sessionId} in ${cwd}${permissionMode ? ` (${permissionMode})` : ""}`);
  let failure = null;
  template.start(request).catch((caught) => {
    powertoysWarn(`new session ${sessionId} failed to start: ${caught.message}`);
    failure = caught;
  });
  // Answered as soon as the session exists with its CLI id (Slack waits a few seconds), not when it has spawned.
  // The wait is by the clock: the start call can resolve before the CLI id is set, so it is no timer of its own.
  let manager = powertoysSessionManager();
  for (let deadline = Date.now() + 15000; Date.now() < deadline; await new Promise((resolve) => setTimeout(resolve, 100))) {
    let record = manager?.sessions.get(sessionId);
    if (record?.cliSessionId) {
      powertoysOpenSession(sessionId);
      return { sessionId, cliSessionId: record.cliSessionId, cwd: record.cwd ?? cwd };
    }
    if (failure) {
      throw failure;
    }
  }
  powertoysWarn(`new session ${sessionId} has no CLI id after 15 s`);
  throw Error("The session did not start within 15 s");
}
/** The Code conversation on screen now: { sessionId, cliSessionId, cwd, title } or null. */
function powertoysSelectedSession() {
  let sessionId = powertoysRouteSessionId();
  let record = sessionId ? powertoysSessionManager()?.sessions.get(sessionId) : null;
  let view = sessionId ? powertoysSessionViews.get(sessionId) : null;
  return record
    ? { sessionId, cliSessionId: record.cliSessionId ?? record.unarchivedCliSessionId ?? null, cwd: record.cwd ?? null, title: view ? powertoysSessionTitle(view) : record.title ?? "" }
    : null;
}

// --- 1. Start from a ticket -----------------------------------------------------------------------
/** The folder a ticket's sessions start in: ticketProjects { "ISS": "E:\\…" }, else the one given. */
function powertoysTicketFolder(ticketId, fallbackFolder) {
  let prefix = String(ticketId).split("-")[0].toUpperCase();
  let mapped = (powertoysSetting("ticketProjects") ?? {})[prefix];
  return powertoysWindowsPath(typeof mapped === "string" && mapped ? mapped : fallbackFolder || "");
}
function powertoysStartFromTicket(ticketId, fallbackFolder) {
  let id = String(ticketId ?? "").trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9]{1,9}-\d{1,6}$/.test(id)) {
    throw Error("A ticket ID looks like ISS-1234");
  }
  let folder = powertoysTicketFolder(id, fallbackFolder);
  if (!folder) {
    throw Error(`No folder for ${id}: open a session in its project first, or set ticketProjects in the settings file`);
  }
  let prompt = String(powertoysSetting("ticketPrompt") || POWERTOYS_TICKET_PROMPT).replace(/\{id\}/g, id);
  powertoysLog(`start from ticket ${id} in ${folder}`);
  return powertoysNewSession({ folder, text: prompt }).then(
    () => ({ id, folder }),
    (caught) => {
      // Without a start request to model it on, the app's own link opens it (prefilled, not yet sent).
      powertoysWarn(`start from ticket: ${caught.message}; opening the new-session link instead`);
      handleClaudeDeepLinkWhenMainViewReady(`${getCcdProtocolScheme(false)}//code/new?folder=${encodeURIComponent(folder)}&q=${encodeURIComponent(prompt)}`);
      return { id, folder, prefilled: true };
    },
  );
}
const POWERTOYS_TICKET_PROMPT =
  "Work on Notion ticket {id}. Fetch it with the Notion tools and read its description, acceptance criteria and comments. " +
  "Then create a branch named {id}-<a short slug of its title> from the up-to-date default branch (or check it out if it exists), " +
  "make a plan with an estimate per step, and implement it.";

// --- 2. Fix CI ---------------------------------------------------------------------------------------
function powertoysFixCi(sessionId) {
  let view = powertoysSessionViews.get(sessionId);
  let pr = powertoysSessionPrs(view).find((each) => /fail|error/i.test(String(each.checks)));
  if (!pr) {
    throw Error("This session has no PR with failing checks");
  }
  let text =
    `CI failed on PR #${pr.number} (${pr.url || pr.repo}). List the failing checks with \`gh pr checks ${pr.number} --repo ${pr.repo}\`, ` +
    `read their logs with \`gh run view <run id> --log-failed --repo ${pr.repo}\`, find the cause, fix it, push, and watch the checks again.`;
  powertoysQueuePrompt(sessionId, text, "fix CI");
  return pr.number;
}

// --- 3. Review comments to answer ---------------------------------------------------------------------
const POWERTOYS_THREADS_QUERY =
  "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){nodes{isResolved isOutdated path line comments(first:20){nodes{author{login} body url createdAt}}}}}}}";
/** Unresolved review threads on every open PR of a session: [{ sessionId, title, pr, path, line, author, body, url, replies }]. */
async function powertoysReviewThreads() {
  let found = [];
  let seen = new Set();
  for (let view of powertoysSessionViews.values()) {
    if (view.isArchived) {
      continue;
    }
    for (let pr of powertoysSessionPrs(view)) {
      let key = `${pr.repo}#${pr.number}`.toLowerCase();
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      let [owner, name] = String(pr.repo).split("/");
      let json = await powertoysExec("gh", ["api", "graphql", "-f", `query=${POWERTOYS_THREADS_QUERY}`, "-F", `owner=${owner}`, "-F", `name=${name}`, "-F", `number=${pr.number}`]).catch((caught) => {
        powertoysWarn(`review comments of ${key}: ${caught.message}`);
        return null;
      });
      let threads = json ? JSON.parse(json)?.data?.repository?.pullRequest?.reviewThreads?.nodes ?? [] : [];
      for (let thread of threads.filter((each) => !each.isResolved)) {
        let comments = thread.comments?.nodes ?? [];
        let first = comments[0];
        if (!first) {
          continue;
        }
        found.push({
          sessionId: view.sessionId,
          title: powertoysSessionTitle(view),
          pr: pr.number,
          repo: pr.repo,
          path: thread.path ?? "",
          line: thread.line ?? null,
          outdated: thread.isOutdated === true,
          author: first.author?.login ?? "",
          body: String(first.body ?? ""),
          url: comments.at(-1)?.url ?? first.url ?? "",
          replies: comments.length - 1,
          at: comments.at(-1)?.createdAt ?? first.createdAt ?? "",
        });
      }
    }
  }
  return found.sort((left, right) => String(right.at).localeCompare(String(left.at)));
}
function powertoysSendReviewThread(thread) {
  let where = thread.path ? ` on ${thread.path}${thread.line ? `:${thread.line}` : ""}` : "";
  let text =
    `Review comment from ${thread.author || "a reviewer"} on PR #${thread.pr}${where} (${thread.url}):\n\n${String(thread.body).slice(0, 4000)}\n\n` +
    "Address it: change the code if it is right, then reply on the thread (gh) saying what you did, or why not.";
  powertoysQueuePrompt(String(thread.sessionId), text, "review comment");
}

// --- 4. The ticket's status follows its PR -------------------------------------------------------------
/** Last seen state per PR ("owner/repo#123" -> "draft" | "open" | "merged" | "closed"), kept across restarts. */
let powertoysPrStates = null;
function powertoysPrStateOf(details) {
  let state = String(details?.state ?? "").toUpperCase();
  return state === "MERGED" ? "merged" : state === "CLOSED" ? "closed" : state === "OPEN" ? (details?.isDraft ? "draft" : "open") : "";
}
async function powertoysOnPrChanged(rows) {
  powertoysPrStates ??= powertoysReadJson("pr-states.json", {});
  let changed = false;
  for (let row of rows) {
    let state = powertoysPrStateOf(row?.details);
    let key = `${row?.repo}#${row?.identifier}`.toLowerCase();
    if (!state || !row?.repo || powertoysPrStates[key] === state) {
      continue;
    }
    let before = powertoysPrStates[key];
    powertoysPrStates[key] = state;
    changed = true;
    // Only a change seen while the app runs moves a ticket (a PR first seen merged does not).
    let status =
      before === "draft" && state === "open"
        ? powertoysSetting("ticketStatusOnReady")
        : (before === "draft" || before === "open") && state === "merged"
          ? powertoysSetting("ticketStatusOnMerged")
          : "";
    if (!before || !status || powertoysSetting("autoTicketStatus") === false) {
      continue;
    }
    for (let view of powertoysSessionsOfPr(row.repo, row.identifier)) {
      let ticket = await powertoysTicketOf(view.sessionId);
      if (!ticket?.id) {
        powertoysLog(`ticket status: PR ${key} is ${state}, but ${view.sessionId} has no ticket`);
        continue;
      }
      // Sessions in one folder all list that folder's PRs, so a PR whose branch names a ticket moves only that ticket
      // (fix/iss-2045-… went to the ISS-2054 session too, 2026-11-04).
      let branch = String(
        (view.prs ?? []).find((pr) => String(pr.repo).toLowerCase() === String(row.repo).toLowerCase() && String(pr.prNumber) === String(row.identifier))?.branch ??
          row.details?.headRefName ??
          "",
      );
      let named = branch.toUpperCase().match(/[A-Z][A-Z0-9]*-\d+/g) ?? [];
      if (named.length && !named.includes(String(ticket.id).toUpperCase())) {
        powertoysLog(`ticket status: PR ${key} (branch ${branch}) is not ${view.sessionId}'s ticket ${ticket.id}; not asked`);
        continue;
      }
      let event = state === "merged" ? "was merged" : "is ready for review";
      powertoysLog(`ticket status: PR ${key} ${event}; asking ${view.sessionId} to set ${ticket.id} to "${status}"`);
      powertoysQueuePrompt(
        view.sessionId,
        `PR #${row.identifier} ${event}. With the Notion tools, set the Status of ticket ${ticket.id} to "${status}", unless it is already at that status or a later one. Change nothing else, and reply in one line.`,
        "ticket status",
      );
    }
  }
  if (changed) {
    powertoysWriteJson("pr-states.json", powertoysPrStates);
  }
}

// --- 6. Most urgent session; a digest of "finished" notifications -------------------------------------
function powertoysMostUrgent() {
  let waiting = [...powertoysSessionViews.values()]
    .filter((view) => !view.isArchived)
    .map((view) => ({ view, state: powertoysStateOf(view), reason: powertoysWaitReason(view) }))
    .filter((item) => item.state === "needsYou" || item.state === "ciFailed" || item.state === "newReply");
  waiting.sort((left, right) => powertoysUrgency(left) - powertoysUrgency(right) || (powertoysSeenAtOf(left.view) ?? 0) - (powertoysSeenAtOf(right.view) ?? 0));
  return waiting[0] ? { sessionId: waiting[0].view.sessionId, reason: waiting[0].reason } : null;
}
let powertoysDigestHeld = [];
let powertoysDigestTimer = null;
let powertoysDigestFirst = null; // the session whose "finished" started the window (shown at once)
/**
 * Groups "finished" notifications (finishedDigestMinutes > 0): the first one shows at once and opens the window;
 * the ones that follow inside it from OTHER sessions are held for one summary at its end. True when held, not shown.
 * The same session finishing again shows at once: its earlier one was already seen, and holding the only pending
 * "finished" for the rest of the window just made it late (9 min, 2026-11-05 05:29 -> 05:38).
 */
function powertoysDigestHold(options) {
  let minutes = Number(powertoysSetting("finishedDigestMinutes")) || 0;
  // One with buttons (the next-step box's question) is never held: a summary would lose them.
  if (options?.actions?.length || minutes <= 0 || !/^idle/.test(String(options?.data?.type ?? ""))) {
    return false;
  }
  let sessionId = powertoysNotificationSessionId(options);
  if (!powertoysDigestTimer) {
    powertoysDigestFirst = sessionId;
    powertoysDigestTimer = setTimeout(powertoysShowDigest, minutes * 60000);
    return false;
  }
  if (sessionId && sessionId === powertoysDigestFirst) {
    powertoysLog(`digest: ${sessionId} finished again inside the window; shown at once`);
    return false;
  }
  powertoysDigestHeld.push({ title: String(options.title ?? ""), sessionId, at: Date.now() });
  powertoysLog(`digest: "${String(options.title ?? "").slice(0, 60)}" held for the summary (${powertoysDigestHeld.length} held)`);
  return true;
}
function powertoysShowDigest() {
  powertoysDigestTimer = null;
  powertoysDigestFirst = null;
  let held = powertoysDigestHeld;
  powertoysDigestHeld = [];
  if (held.length === 0) {
    return;
  }
  let names = [...new Set(held.map((item) => item.title).filter(Boolean))];
  electronNotificationBackend.show(
    {
      title: held.length === 1 ? names[0] || "A session finished" : `${held.length} sessions finished`,
      body: names.slice(0, 6).join(" · "),
      tag: "powertoys-digest",
      data: { type: "generic", sessionId: held[0].sessionId ?? undefined },
    },
    (interaction) => {
      if (interaction?.action === "click" && held[0].sessionId) {
        powertoysOpenSession(held[0].sessionId);
      }
    },
  );
}

// --- 7. The day's timeline: when each session worked, waited for you, or rested ----------------------
const powertoysTimelineLast = new Map(); // sessionId -> state last recorded
function powertoysTimelineState(view) {
  let state = powertoysStateOf(view);
  return view.turnRunning ? "working" : state === "needsYou" || state === "ciFailed" ? "waiting" : "idle";
}
function powertoysRecordTimeline() {
  let file = powertoysPath.join(powertoysDir(), "timeline", `${new Date().toLocaleDateString("sv")}.jsonl`);
  let lines = [];
  for (let view of powertoysSessionViews.values()) {
    let state = powertoysTimelineState(view);
    if (powertoysTimelineLast.get(view.sessionId) !== state) {
      powertoysTimelineLast.set(view.sessionId, state);
      lines.push(JSON.stringify({ at: Date.now(), sessionId: view.sessionId, state, title: powertoysSessionTitle(view) }));
    }
  }
  if (lines.length) {
    powertoysFs.mkdirSync(powertoysPath.dirname(file), { recursive: true });
    powertoysFs.appendFileSync(file, `${lines.join("\n")}\n`);
  }
}
/** { day, now, sessions: [{ sessionId, title, spans: [{ state, from, to }] }] } for a day ("YYYY-MM-DD"). */
function powertoysTimeline(day = new Date().toLocaleDateString("sv")) {
  let file = powertoysPath.join(powertoysDir(), "timeline", `${String(day).replace(/[^\d-]/g, "")}.jsonl`);
  let events = powertoysFs.existsSync(file)
    ? powertoysFs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
    : [];
  let end = day === new Date().toLocaleDateString("sv") ? Date.now() : new Date(`${day}T23:59:59`).getTime();
  let bySession = new Map();
  for (let event of events) {
    let item = bySession.get(event.sessionId) ?? { sessionId: event.sessionId, title: event.title, spans: [] };
    let open = item.spans.at(-1);
    if (open && open.to === null) {
      open.to = event.at;
    }
    item.title = event.title || item.title;
    item.spans.push({ state: event.state, from: event.at, to: null });
    bySession.set(event.sessionId, item);
  }
  let sessions = [...bySession.values()]
    .map((item) => ({ ...item, spans: item.spans.map((span) => ({ ...span, to: span.to ?? end })).filter((span) => span.state !== "idle") }))
    .filter((item) => item.spans.length > 0);
  return { day, now: end, sessions };
}

// --- 8. Worktrees: branch, PR state, size, last use; remove the merged ones ----------------------------
async function powertoysWorktrees() {
  let { gitWorktreeManager } = await Promise.resolve().then(() => require("./git-worktree-manager.js"));
  let list = [];
  for (let [name, worktree] of Object.entries(gitWorktreeManager.getWorktrees())) {
    if (!worktree?.path || !powertoysFs.existsSync(worktree.path)) {
      continue;
    }
    let branch = await powertoysExec("git", ["-C", worktree.path, "rev-parse", "--abbrev-ref", "HEAD"]).then((out) => out.trim()).catch(() => "");
    let dirty = await powertoysExec("git", ["-C", worktree.path, "status", "--porcelain"]).then((out) => out.trim().length > 0).catch(() => null);
    let pr = branch && branch !== "HEAD"
      ? await powertoysExec("gh", ["pr", "list", "--head", branch, "--state", "all", "--json", "number,state,url", "--limit", "1"], { cwd: worktree.path })
          .then((out) => JSON.parse(out)[0] ?? null)
          .catch(() => null)
      : null;
    let lastUsed = 0;
    try {
      lastUsed = powertoysFs.statSync(powertoysPath.join(worktree.path, ".git")).mtimeMs;
    } catch {}
    let view = worktree.leasedBy ? powertoysSessionViews.get(worktree.leasedBy) : null;
    list.push({
      name,
      path: worktree.path,
      branch,
      dirty,
      pr: pr ? { number: pr.number, state: String(pr.state).toLowerCase(), url: pr.url } : null,
      session: view ? { sessionId: view.sessionId, title: powertoysSessionTitle(view), archived: view.isArchived === true } : null,
      lastUsed,
    });
  }
  return list.sort((left, right) => left.lastUsed - right.lastUsed);
}
/** Removes the named worktrees through the app (its records stay right); only clean ones whose PR merged. */
async function powertoysRemoveWorktrees(names) {
  let { gitWorktreeManager } = await Promise.resolve().then(() => require("./git-worktree-manager.js"));
  let current = new Map((await powertoysWorktrees()).map((each) => [each.name, each]));
  let removed = [];
  for (let name of Array.isArray(names) ? names : []) {
    let worktree = current.get(name);
    if (!worktree || worktree.dirty !== false || worktree.pr?.state !== "merged") {
      powertoysWarn(`worktrees: ${name} kept (not clean, or its PR is not merged)`);
      continue;
    }
    if (await gitWorktreeManager.removeWorktreeByName(name)) {
      removed.push(name);
    }
  }
  powertoysLog(`worktrees: removed ${removed.length} of ${names?.length ?? 0}`);
  return removed;
}

// --- 9. Cost and context warnings --------------------------------------------------------------------------
const powertoysWarned = new Map(); // sessionId -> { cost, context, size } thresholds already warned about
/**
 * { [sessionId]: { cost, contextPercent, contextTokens, idleMs, cacheTtlMs, over: [...] } } for the open sessions.
 * Every request re-reads the whole context, so a long session spends that much on each reply however small:
 *   - "size": the context passed contextNudgeTokens (the tab's chip turns amber; no notification by itself);
 *   - "done": past that size, and the last turn committed, pushed, opened a PR or made a release, and has ended. The
 *     task is done, the next one needs little of the history, so compacting or a fresh start costs no quality. This
 *     is the one that notifies, once per finished task;
 *   - "cold": past that size and idle longer than its prompt cache lives (1 h or 5 min). The next message re-writes
 *     the whole context at 1.25-2x the input price; for a new task a new session skips that (shown on the tab).
 */
async function powertoysSessionLimits(sessionIds) {
  let costLimit = Number(powertoysSetting("costWarnUsd")) || 0;
  let contextLimit = Number(powertoysSetting("contextWarnPercent")) || 0;
  let sizeLimit = Number(powertoysSetting("contextNudgeTokens")) || 0;
  let usage = await powertoysUsage(sessionIds).catch(() => null);
  let result = {};
  for (let sessionId of sessionIds) {
    let info = await powertoysStatusInfo(sessionId).catch(() => null);
    let model = String(info?.model ?? "");
    let window = getContextWindowForModel(model, model) ?? (/\[1m\]/i.test(model) ? 1000000 : 200000);
    let cost = usage?.sessions?.[sessionId]?.total?.cost ?? 0;
    let contextTokens = info?.contextTokens ?? 0;
    let contextPercent = contextTokens ? Math.round((contextTokens / window) * 100) : 0;
    let big = sizeLimit > 0 && contextTokens >= sizeLimit;
    let idle = big && info && !info.turnRunning;
    let idleMs = idle && info.lastResponseAt ? Date.now() - info.lastResponseAt : 0;
    let cacheTtlMs = info?.cacheTtlMs || 300000;
    let over = [
      ...(costLimit > 0 && cost >= costLimit ? ["cost"] : []),
      ...(contextLimit > 0 && contextPercent >= contextLimit ? ["context"] : []),
      ...(big ? ["size"] : []),
      ...(idle && info.workDoneAt > 0 && info.workDoneAt >= info.turnStartedAt ? ["done"] : []),
      ...(idleMs > cacheTtlMs ? ["cold"] : []),
    ];
    result[sessionId] = { cost, contextPercent, contextTokens, contextEstimated: Boolean(info?.contextEstimated), idleMs, cacheTtlMs, over };
    let warned = powertoysWarned.get(sessionId) ?? {};
    for (let kind of over) {
      // "size" and "cold" only mark the tab. "done" comes once per finished task (its commit or push time).
      let key = kind === "done" ? info.workDoneAt : true;
      if (kind !== "size" && kind !== "cold" && warned[kind] !== key) {
        warned[kind] = key;
        let view = powertoysSessionViews.get(sessionId);
        let title = powertoysSessionTitle(view);
        let size = `${Math.round(contextTokens / 1000)}k`;
        powertoysLog(kind === "done" ? `limits: ${sessionId} finished a task at ${size} of context (work went out ${new Date(info.workDoneAt).toISOString()})` : `limits: ${sessionId} passed its ${kind} threshold (${kind === "cost" ? `${cost.toFixed(2)}` : size})`);
        electronNotificationBackend.show(
          {
            title:
              kind === "cost" ? `Over ${costLimit}: ${title}` : kind === "context" ? `Context ${contextPercent}% full: ${title}` : `Task done, ${size} of context: ${title}`,
            body:
              kind === "done"
                ? `Every reply here re-reads all ${size}. The next task needs little of it: start fresh from a handoff, or compact, before you send it.`
                : kind === "cost"
                  ? `About $${cost.toFixed(2)} so far.`
                  : `It has about ${size} tokens of context.`,
            tag: `powertoys-limit-${kind}-${sessionId}`,
            data: { type: "generic", sessionId },
            actions: [
              { type: "compact", text: "Compact now" },
              { type: "fresh", text: "Start fresh" },
            ],
          },
          (interaction) => {
            if (interaction?.action === "click") {
              powertoysOpenSession(sessionId);
            } else if (interaction?.action === "action" && interaction.actionType === "compact") {
              try {
                powertoysQueuePrompt(sessionId, "/compact", "compact now");
              } catch (caught) {
                powertoysWarn(`limits: compact now for ${sessionId}: ${caught.message}`);
              }
            } else if (interaction?.action === "action" && interaction.actionType === "fresh") {
              powertoysStartFresh(sessionId).catch((caught) => powertoysWarn(`start fresh: ${caught.message}`));
            }
          },
        );
      }
    }
    powertoysWarned.set(sessionId, warned);
  }
  return result;
}
/**
 * Start fresh: the session writes a short handoff (goal, state, decisions, files, next steps), and a new session in
 * its folder starts from that instead of the whole conversation. The old one stays as it is.
 */
const powertoysFreshStarts = new Set(); // sessions asked for a handoff, not yet answered
async function powertoysStartFresh(sessionId) {
  let manager = powertoysSessionManager();
  let record = manager?.sessions.get(sessionId);
  let view = powertoysSessionViews.get(sessionId);
  let folder = record?.cwd ?? view?.cwd;
  if (!record?.cliSessionId || !folder) {
    throw Error("That conversation has no transcript or folder to start fresh from");
  }
  if (powertoysFreshStarts.has(sessionId)) {
    throw Error("A handoff for that conversation is already being written");
  }
  powertoysFreshStarts.add(sessionId);
  try {
    // Markdown lines, not XML-style tags: the chat renders the answer as Markdown and showed <handoff-…> tags raw.
    let id = require("node:crypto").randomUUID().slice(0, 8);
    let opening = `## Handoff ${id}`;
    let closing = `*End of handoff ${id}*`;
    powertoysQueuePrompt(
      sessionId,
      `This conversation has grown long, so the app will open a fresh session that starts from your handoff instead of the whole history; ` +
        `you do not need to start it. Write that handoff now and nothing else. Its first line is exactly \`${opening}\` and its last line is exactly \`${closing}\`. ` +
        `In between: the goal; what is done and what is left; ` +
        `decisions made and why; constraints and things that did not work; the files, branches, commands and ids that matter; the next steps. ` +
        `Be complete but brief (aim for under 1,500 words): the new session knows nothing else. Do not start on the next steps.`,
      "start fresh",
    );
    powertoysLog(`start fresh: asked ${sessionId} for a handoff (${id})`);
    // Read back from its transcript once its answer holds the marked block (up to 15 minutes).
    let pattern = new RegExp(`^[^\\n]*Handoff ${id}[^\\n]*\\n([\\s\\S]*?)^[^\\n]*End of handoff ${id}[^\\n]*$`, "mi");
    for (let deadline = Date.now() + 15 * 60000; Date.now() < deadline; ) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      let answer = await powertoysTranscripts("lastAnswer", { cliSessionId: record.cliSessionId }).catch(() => null);
      let handoff = pattern.exec(String(answer ?? ""))?.[1]?.trim();
      if (!handoff) {
        continue;
      }
      let title = powertoysSessionTitle(view);
      let started = await powertoysNewSession({
        folder,
        text: `This continues the conversation "${title}" in a fresh session (that one had grown too long). Its handoff:\n\n${handoff}\n\nRead what you need and carry on from the next steps.`,
      });
      powertoysLog(`start fresh: ${sessionId} -> ${started.sessionId} (${handoff.length} characters of handoff)`);
      return started;
    }
    throw Error("No handoff came back within 15 minutes");
  } finally {
    powertoysFreshStarts.delete(sessionId);
  }
}

// --- 10. Per-project standing instructions (added to every new session's system prompt) ----------------
function powertoysProjectInstructions(cwd) {
  let folder = powertoysWindowsPath(String(cwd ?? "")).toLowerCase();
  for (let entry of Object.values(powertoysSetting("projectInstructions") ?? {})) {
    let root = typeof entry?.folder === "string" ? powertoysWindowsPath(entry.folder).toLowerCase() : "";
    if (root && entry.enabled !== false && String(entry.text ?? "").trim() && (folder === root || folder.startsWith(`${root}\\`))) {
      return String(entry.text).trim();
    }
  }
  return "";
}
function powertoysApplyProjectInstructions(startOptions) {
  let text = powertoysProjectInstructions(startOptions?.cwd);
  if (text) {
    startOptions.systemPromptAppend = [startOptions.systemPromptAppend, `Project instructions (from the person, for every session in this project):\n${text}`].filter(Boolean).join("\n\n");
    powertoysLog(`new session in ${startOptions.cwd}: project instructions added (${text.length} characters)`);
  }
}
Object.defineProperty(exports, "powertoysApplyProjectInstructions", { enumerable: true, get: () => powertoysApplyProjectInstructions });
function powertoysSetProjectInstructions(key, folder, text, enabled) {
  let all = { ...(powertoysSetting("projectInstructions") ?? {}) };
  if (String(text ?? "").trim()) {
    all[key] = { folder: powertoysWindowsPath(folder), text: String(text), enabled: enabled !== false };
  } else {
    delete all[key];
  }
  powertoysSetSetting("projectInstructions", all);
  return all;
}


// --- Start-up and IPC --------------------------------------------------------------------------------------------
function powertoysStartFlow() {
  getForgeStateTracker().subscribe((rows) => powertoysOnPrChanged(rows).catch((caught) => powertoysWarn(`ticket status: ${caught.message}`)));
  setInterval(powertoysRecordTimeline, 15000).unref();
}
try {
  powertoysHandle("startFromTicket", (event, ticketId, folder) => powertoysStartFromTicket(ticketId, folder));
  powertoysHandle("fixCi", (event, sessionId) => powertoysFixCi(String(sessionId ?? "")));
  powertoysHandle("reviewThreads", () => powertoysReviewThreads());
  powertoysHandle("sendReviewThread", (event, thread) => powertoysSendReviewThread(thread));
  powertoysHandle("broadcast", (event, sessionIds, text) => {
    for (let sessionId of Array.isArray(sessionIds) ? sessionIds : []) {
      powertoysQueuePrompt(String(sessionId), String(text ?? ""), "broadcast");
    }
    return sessionIds.length;
  });
  powertoysHandle("mostUrgent", () => powertoysMostUrgent());
  powertoysHandle("dayTimeline", (event, day) => powertoysTimeline(day ?? undefined));
  powertoysHandle("worktrees", () => powertoysWorktrees());
  powertoysHandle("removeWorktrees", (event, names) => powertoysRemoveWorktrees(names));
  powertoysHandle("sessionLimits", (event, sessionIds) => powertoysSessionLimits(Array.isArray(sessionIds) ? sessionIds.map(String) : []));
  powertoysHandle("compactNow", (event, sessionId) => powertoysQueuePrompt(String(sessionId), "/compact", "compact now"));
  // Answers once the handoff is asked for; the new session opens by itself when it comes back.
  powertoysHandle("startFresh", (event, sessionId) => {
    powertoysStartFresh(String(sessionId)).catch((caught) => powertoysWarn(`start fresh: ${caught.message}`));
    return true;
  });
  powertoysHandle("projectInstructions", (event, key, folder, text, enabled) => powertoysSetProjectInstructions(String(key), String(folder), text, enabled));
} catch (caught) {
  logger.error("[powertoys] registering the flow IPC failed: %o", caught);
}

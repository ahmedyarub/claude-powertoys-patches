// ---------------------------------------------------------------------------------------------
// Powertoys (local addition): notification inbox, per-session mute, and answering waiting
// permission requests from the tray.
//
// Inbox: every notification the Electron provider (platform/0196) shows is recorded here with its
// buttons and its interaction callback, so a dismissed permission or question can still be answered
// from the inbox: the press is replayed through the same callback the notification's own button
// uses. Callbacks live only in this run; the list is not saved to disk.
// ---------------------------------------------------------------------------------------------
const POWERTOYS_INBOX_LIMIT = 200;
const powertoysInbox = [];
const powertoysInboxCallbacks = new Map();
var powertoysInboxNextId = 1;

/** The session a notification belongs to: its data, else its group ("session-<id>"). */
function powertoysNotificationSessionId(options) {
  if (typeof options?.data?.sessionId === "string") {
    return options.data.sessionId;
  }
  let match = /^session-(.+)$/.exec(options?.groupId ?? "");
  return match ? match[1] : null;
}
/**
 * Records a notification about to be shown and returns the interaction callback to use instead of
 * `onInteraction`: it notes what happened to the notification, then calls the original.
 */
function powertoysInboxRecord(options, notificationId, onInteraction) {
  let entry = {
    id: powertoysInboxNextId++,
    at: Date.now(),
    tag: notificationId,
    title: String(options?.title ?? ""),
    body: String(options?.body ?? ""),
    type: options?.data?.type ?? "generic",
    sessionId: powertoysNotificationSessionId(options),
    requestId: typeof options?.data?.requestId === "string" ? options.data.requestId : null,
    // A drop-down's items are offered as one button each ("<type>:<item index>").
    actions: (options?.actions ?? []).flatMap((action) =>
      Array.isArray(action.selection)
        ? action.selection.map((item, index) => ({ type: `${action.type}:${index}`, text: item }))
        : [{ type: action.type, text: action.text }],
    ),
    reply: options?.reply ? { placeholder: options.reply.placeholder ?? "" } : null,
    state: "shown",
  };
  // A notification shown again under the same tag (the next question, a re-alert) replaces the old one.
  for (let other of powertoysInbox) {
    if (other.tag === entry.tag && other.state === "shown") {
      other.state = "replaced";
      powertoysInboxCallbacks.delete(other.id);
    }
  }
  powertoysInbox.unshift(entry);
  for (let dropped of powertoysInbox.splice(POWERTOYS_INBOX_LIMIT)) {
    powertoysInboxCallbacks.delete(dropped.id);
  }
  let wrapped = (interaction) => {
    if (interaction?.action === "action" || interaction?.action === "reply") {
      entry.state = "answered";
      let pressed = typeof interaction.selectionIndex === "number" ? `${interaction.actionType}:${interaction.selectionIndex}` : interaction.actionType;
      entry.answer = interaction.action === "reply" ? interaction.reply : entry.actions.find((action) => action.type === pressed)?.text ?? pressed;
    } else if (interaction?.action === "click") {
      entry.state = entry.state === "shown" ? "opened" : entry.state;
    } else if (interaction?.action === "close") {
      entry.state = entry.state === "shown" ? "dismissed" : entry.state;
    }
    powertoysEvents.emit("inbox");
    return onInteraction?.(interaction);
  };
  powertoysInboxCallbacks.set(entry.id, { callback: wrapped, options });
  powertoysEvents.emit("inbox");
  return wrapped;
}
/** Whether the request behind an entry still waits for an answer. */
function powertoysInboxAnswerable(entry) {
  if (!powertoysInboxCallbacks.has(entry.id) || entry.state === "answered" || entry.state === "replaced") {
    return false;
  }
  if (entry.actions.length === 0 && !entry.reply) {
    return false;
  }
  if (entry.requestId) {
    return (
      notificationService.blockingRequestIds.has(entry.requestId) ||
      notificationService.activeAskUserQuestionNotifications.has(entry.requestId)
    );
  }
  return entry.state === "shown" || entry.state === "dismissed";
}
function powertoysInboxList() {
  return powertoysInbox.map((entry) => ({ ...entry, answerable: powertoysInboxAnswerable(entry), muted: powertoysSessionMuted(entry.sessionId) }));
}
/** Replays a button press, a typed answer or a click on the body through the notification's own callback. */
function powertoysInboxAnswer(entryId, kind, value) {
  let entry = powertoysInbox.find((other) => other.id === entryId);
  let registered = entry && powertoysInboxCallbacks.get(entry.id);
  if (!registered) {
    throw Error("That notification is no longer available");
  }
  let data = registered.options.data;
  if (kind === "open") {
    registered.callback({ action: "click", data });
  } else {
    if (!powertoysInboxAnswerable(entry)) {
      throw Error("Already answered");
    }
    if (kind === "action") {
      if (!entry.actions.some((action) => action.type === value)) {
        throw Error("Unknown button");
      }
      let item = /^(.*):(\d+)$/.exec(value);
      let isItem = item && (registered.options.actions ?? []).some((action) => action.type === item[1] && Array.isArray(action.selection));
      registered.callback(isItem ? { action: "action", actionType: item[1], selectionIndex: Number(item[2]), data } : { action: "action", actionType: value, data });
    } else if (kind === "reply") {
      registered.callback({ action: "reply", reply: String(value ?? ""), data });
    } else {
      throw Error(`unknown answer kind ${kind}`);
    }
  }
  // The pop-up, if Windows still shows it, is answered now.
  notificationService.backend?.close?.(entry.tag);
  powertoysLog(`inbox: ${kind} on '${entry.title}'${kind === "action" ? ` (${value})` : ""}`);
  powertoysEvents.emit("inbox");
  return powertoysInboxList();
}
/**
 * The person has the session on screen, here or on the phone: what its notifications told of is read. A permission or
 * question still waiting for its answer stays as it is.
 */
function powertoysInboxMarkSessionRead(sessionId) {
  let read = 0;
  for (let entry of powertoysInbox) {
    if (entry.sessionId === sessionId && entry.state === "shown" && !entry.requestId) {
      entry.state = "read";
      read++;
    }
  }
  if (read > 0) {
    powertoysLog(`inbox: ${read} notification(s) of session ${sessionId} read`);
    powertoysEvents.emit("inbox");
  }
}
/**
 * Mark everything as read (the sidebar's session menu, the tray menu): every Code session is marked read in the sidebar
 * through the page's own set_unread command (as its sidebar tool sends it), the replies Powertoys counts as new are seen,
 * and the inbox's notifications are read. A permission or question still waiting stays as it is, and the page leaves a
 * session in a hidden section unread (it refuses, so it does not drop out of sight).
 */
async function powertoysMarkEverythingRead() {
  let now = Date.now();
  // Archived sessions are not in the sidebar's lists (their section is hidden, so the page would refuse them).
  let sessionIds = [...powertoysSessionViews.values()].filter((view) => !view.isArchived).map((view) => view.sessionId);
  for (let sessionId of sessionIds) {
    powertoysSeenAt.set(sessionId, now);
  }
  let notifications = 0;
  for (let entry of powertoysInbox) {
    if (entry.state === "shown" && !entry.requestId) {
      entry.state = "read";
      notifications++;
    }
  }
  if (notifications > 0) {
    powertoysEvents.emit("inbox");
  }
  powertoysScheduleStatus();
  let { powertoysSendSidebarCommand } = require("./ccd-host-core.js");
  let marked = 0;
  let refused = [];
  for (let sessionId of sessionIds) {
    let result = await powertoysSendSidebarCommand({ kind: SidebarCommandKind.SetUnread, sessionId, unread: false });
    if (result.ok) {
      marked += result.changedCount ?? 0;
    } else {
      refused.push(`${powertoysSessionTitle(powertoysSessionViews.get(sessionId) ?? { sessionId })}: ${result.error ?? "no reason given"}`);
    }
  }
  powertoysLog(`marked everything read: ${marked} session(s) in the sidebar, ${notifications} notification(s); ${refused.length} left unread`);
  for (let line of refused) {
    powertoysWarn(`mark everything read: ${line}`);
  }
  return { sessions: marked, notifications, leftUnread: refused.length };
}
function powertoysInboxClear() {
  for (let index = powertoysInbox.length - 1; index >= 0; index--) {
    if (!powertoysInboxAnswerable(powertoysInbox[index])) {
      powertoysInboxCallbacks.delete(powertoysInbox[index].id);
      powertoysInbox.splice(index, 1);
    }
  }
  powertoysEvents.emit("inbox");
  return powertoysInboxList();
}

// --- A finished turn's notification: the next-step box's question and buttons ----------------------
const POWERTOYS_NEXT_STEP_ACTIONS = {
  commit: "Commit…",
  create_pr: "Create PR…",
  merge: "Merge…",
  fix_ci: "Fix CI…",
  address_comments: "Address comments…",
  resolve_conflicts: "Resolve conflicts…",
  verify: "Verify…",
  archive: "Archive…",
  new_session: "New session…",
};
/**
 * What showIdleNotification adds for a turn that ended with a question in its next-step box
 * (turnWrapUp.nextStep, ccd-start-errors-turn-plan.js): the question as the text and its buttons.
 * A reply is sent as the person's message, as the box's own button does; an app action (commit, PR)
 * is the page's to run, so it opens the session. The app drops turnWrapUp as soon as a message is
 * sent, so a button whose box is no longer the session's opens the session instead of answering.
 */
function powertoysNextStepNotification(record) {
  let box = record?.turnWrapUp;
  let nextStep = box?.nextStep;
  if (!nextStep) {
    return undefined;
  }
  let { sessionId } = record;
  return {
    body: sanitizeNotificationText(nextStep.ask),
    actions: nextStep.actions.map(({ label, action }, index) => ({
      type: `next-step-${index}`,
      text: label ?? POWERTOYS_NEXT_STEP_ACTIONS[action] ?? "Open",
    })),
    onAction: async (type) => {
      let { label, action } = nextStep.actions[Number(type.slice("next-step-".length))];
      let manager = powertoysSessionManager();
      if (label === undefined || manager?.sessions.get(sessionId)?.turnWrapUp !== box) {
        powertoysLog(`next step: ${sessionId} opened (${label === undefined ? `app action ${action}` : "its box was already answered or replaced"})`);
        powertoysOpenSession(sessionId);
        return;
      }
      let result = await manager.sendMessage(sessionId, label).catch((caught) => ({ delivered: false, reason: caught.message }));
      if (result?.delivered === false) {
        powertoysWarn(`next step: the answer to ${sessionId} was not delivered: ${result.reason}`);
        powertoysOpenSession(sessionId);
        return;
      }
      powertoysLog(`next step: ${sessionId} answered from its notification`);
    },
  };
}

// --- Is someone at the PC? -----------------------------------------------------------------------
// The app counts a session as seen whenever its window is in front with the session open, also with nobody there: a
// permission request then waited without a sound. Here it counts only with recent mouse or keyboard input.
const POWERTOYS_LOOKING_SECONDS = 30;
const POWERTOYS_UNSEEN_CHECK_MS = 5000;
const powertoysUnseenChecks = new Map(); // requestId -> the timer that looks at it again
function powertoysPersonLooking() {
  return !isUserIdleOrScreenLocked(POWERTOYS_LOOKING_SECONDS);
}
/**
 * Whether the person has left the PC, which is when the phone is notified: Slack's rule, no input for 10 minutes
 * (phoneAfterIdleMinutes, 0 = always notify the phone) or for one minute with the screen locked.
 */
function powertoysPersonAway() {
  let minutes = Number(powertoysSetting("phoneAfterIdleMinutes"));
  return minutes > 0 && getSystemIdleSeconds() >= (isScreenLocked() ? Math.min(minutes, 1) : minutes) * 60;
}
/** A request whose card was in view when it came: its notification shows once it is no longer seen and still waits. */
function powertoysNotifyOnceUnseen(service, { requestId, product, sessionId }, show) {
  clearInterval(powertoysUnseenChecks.get(requestId));
  let stop = () => {
    clearInterval(timer);
    powertoysUnseenChecks.delete(requestId);
  };
  let timer = setInterval(() => {
    if (!service.blockingRequestIds.has(requestId)) {
      stop();
    } else if (!powertoysPersonLooking() || !service.isCardInView(product, sessionId)) {
      stop();
      powertoysLog(`notifications: ${requestId} of ${sessionId} still waits and is no longer in view: shown now`);
      show();
    }
  }, POWERTOYS_UNSEEN_CHECK_MS);
  powertoysUnseenChecks.set(requestId, timer);
}

// --- The phone is told only while nobody is at the PC, as Slack does -------------------------------
// The phone app notifies from /desktop/events (0358) alone, so what is left out there makes no sound. What it was told
// of stays listed until it is answered or read, also after the person is back: leaving it out takes the notification away.
const powertoysPhoneTold = new Set();
const powertoysPhoneHeldAlerts = new Map(); // alert key -> the latest alert held back
function powertoysPhoneNotified() {
  return powertoysPersonAway() || !(Number(powertoysSetting("phoneAfterIdleMinutes")) > 0);
}
/** The waiting sessions and permission requests the phone hears of now. */
function powertoysForPhone(waiting, permissions) {
  let notify = powertoysPhoneNotified();
  let waitKey = (item) => `${item.sessionId}:${item.state}:${item.reason}:${item.turnStartedAt}`;
  let told = {
    waiting: waiting.filter((item) => notify || powertoysPhoneTold.has(waitKey(item))),
    permissions: permissions.filter((request) => notify || powertoysPhoneTold.has(request.requestId)),
  };
  powertoysPhoneTold.clear();
  for (let key of [...told.waiting.map(waitKey), ...told.permissions.map((request) => request.requestId)]) {
    powertoysPhoneTold.add(key);
  }
  return told;
}
var powertoysWasAway = false;
/** Leaving the PC tells the phone what still waits; both ways the lists are made again. */
function powertoysCheckAway() {
  let away = powertoysPersonAway();
  if (away === powertoysWasAway) {
    return;
  }
  powertoysWasAway = away;
  powertoysLog(`away: ${away ? "nobody at the PC, the phone is notified" : "back at the PC, the phone is not notified"}`);
  powertoysRecomputeStatus();
  if (away) {
    let held = [...powertoysPhoneHeldAlerts.values()];
    powertoysPhoneHeldAlerts.clear();
    held.forEach((alert) => powertoysEvents.emit("alert", alert));
  }
}
electron.app.whenReady().then(() => setInterval(powertoysCheckAway, 5000));

// --- Per-session mute: the settings key mutedSessions lists session ids ---------------------------
function powertoysSessionMuted(sessionId) {
  if (typeof sessionId !== "string" || !sessionId) {
    return false;
  }
  try {
    let muted = powertoysSetting("mutedSessions");
    return Array.isArray(muted) && muted.includes(sessionId);
  } catch {
    return false;
  }
}
function powertoysSetSessionMuted(sessionId, muted) {
  if (typeof sessionId !== "string" || !/^[\w-]+$/.test(sessionId)) {
    throw Error("bad session id");
  }
  let list = (powertoysSetting("mutedSessions") ?? []).filter((other) => other !== sessionId);
  if (muted) {
    list.push(sessionId);
  }
  powertoysSetSetting("mutedSessions", list);
  powertoysLog(`notifications ${muted ? "muted" : "unmuted"} for ${sessionId}`);
  return list;
}

// --- Waiting permission requests, answered from the tray ------------------------------------------
/** Pending permission requests that a plain Allow once / Deny can answer, as the notification would. */
function powertoysPendingPermissions() {
  let manager = powertoysSessionManager();
  if (!manager) {
    return [];
  }
  let pending = [];
  for (let record of manager.sessions.values()) {
    for (let request of manager.permissionBroker?.getPendingRequestsForSession(record.sessionId) ?? []) {
      let allowable =
        request.toolName !== "AskUserQuestion" &&
        request.defaultToNo !== true &&
        request.onlyOnCard !== true &&
        !requiresSessionToolApproval(request.toolName, request.input) &&
        !requiresUserInteractionPrompt(request);
      pending.push({
        requestId: request.requestId,
        sessionId: record.sessionId,
        title: powertoysSessionTitle(record),
        toolName: request.toolName,
        description: request.description ?? "",
        allowable,
      });
    }
  }
  return pending;
}
function powertoysAnswerPermission(requestId, decision) {
  notificationService.handlePermissionResponse("ccd", requestId, decision);
  powertoysLog(`tray: permission ${decision} for ${requestId}`);
}
function powertoysPendingPermissionMenuItems() {
  let pending = powertoysPendingPermissions();
  if (pending.length === 0) {
    return [];
  }
  let allowable = pending.filter((request) => request.allowable);
  let label = (request) => `${request.title} · ${formatNotificationToolName(request.toolName)}${request.description ? `: ${request.description}` : ""}`.replace(/\s+/g, " ").replace(/&/g, "&&").slice(0, 110);
  return [
    { label: `Permission requests (${pending.length})`, enabled: false },
    ...pending.slice(0, 10).map((request) => ({
      label: label(request),
      submenu: [
        ...(request.allowable
          ? [
              { label: "Allow once", click: () => powertoysAnswerPermission(request.requestId, "once") },
              { label: "Deny", click: () => powertoysAnswerPermission(request.requestId, "deny") },
              { type: "separator" },
            ]
          : [{ label: "Needs the in-app card", enabled: false }]),
        { label: "Open the session", click: () => powertoysOpenSession(request.sessionId) },
      ],
    })),
    ...(allowable.length > 1
      ? [{ label: `Allow all ${allowable.length} once`, click: () => allowable.forEach((request) => powertoysAnswerPermission(request.requestId, "once")) }]
      : []),
    { type: "separator" },
  ];
}

try {
  powertoysHandle("inbox", (event, operation, ...args) => {
    if (operation === "list") {
      return powertoysInboxList();
    }
    if (operation === "answer") {
      return powertoysInboxAnswer(...args);
    }
    if (operation === "clear") {
      return powertoysInboxClear();
    }
    if (operation === "markEverythingRead") {
      return powertoysMarkEverythingRead();
    }
    throw Error(`unknown inbox operation ${operation}`);
  });
  powertoysHandle("muteSession", (event, sessionId, muted) => powertoysSetSessionMuted(sessionId, muted === true));
} catch (caught) {
  logger.error("[powertoys] registering the notification IPC failed: %o", caught);
}

// The page's inbox panel follows changes; the tray menu is rebuilt with the status (sessions/0342).
powertoysEvents.on("inbox", () => {
  powertoysBroadcast("powertoys:inbox", null);
  powertoysSaveShownNotifications();
});

// --- After a restart: only the notifications that were on screen before it come back ------------------------
// A few minutes after a restart the app could show a session's notification again for something from before it,
// though none was on screen then. For a while after the start, a session's notification shows only when one of its
// kind was on screen before the restart (notifications-shown.json, kept as the inbox changes) or the session ran a
// turn in this run (powertoysTurnStartedAt). Remote sessions' notifications (the page sees their turns end) and ones
// about no session are left alone. Every decision is logged.
const POWERTOYS_RESTART_GRACE_MS = 15 * 60 * 1000;
const POWERTOYS_SHOWN_FILE = "notifications-shown.json";
const powertoysRunStartedAt = Date.now();
let powertoysShownBefore = null; // "sessionId|type" of the notifications on screen when the last run ended
function powertoysShownBeforeRestart() {
  if (!powertoysShownBefore) {
    let list = powertoysReadJson(POWERTOYS_SHOWN_FILE, []);
    powertoysShownBefore = new Set((Array.isArray(list) ? list : []).map((each) => `${each.sessionId}|${each.type}`));
    powertoysLog(`notifications: ${powertoysShownBefore.size} on screen before the restart`);
  }
  return powertoysShownBefore;
}
function powertoysSaveShownNotifications() {
  powertoysShownBeforeRestart();
  let shown = powertoysInbox.filter((entry) => entry.state === "shown" && entry.sessionId).map(({ sessionId, type, title, at }) => ({ sessionId, type, title, at }));
  powertoysWriteJson(POWERTOYS_SHOWN_FILE, shown);
}
/** Whether a notification about to show is one from before the restart that was not on screen then (not shown). */
function powertoysStaleAfterRestart(options) {
  let sessionId = powertoysNotificationSessionId(options);
  let type = String(options?.data?.type ?? "generic");
  if (Date.now() - powertoysRunStartedAt > POWERTOYS_RESTART_GRACE_MS || !sessionId || /^remote_/.test(type)) {
    return false;
  }
  let before = powertoysShownBeforeRestart().has(`${sessionId}|${type}`);
  let ran = powertoysTurnStartedAt.has(sessionId);
  let minutes = Math.round((Date.now() - powertoysRunStartedAt) / 6000) / 10;
  powertoysLog(
    `notifications: ${before || ran ? "allowed" : "dropped"} ${minutes} min after the start: ${type} for ${sessionId} "${String(options?.title ?? "").slice(0, 80)}" (${before ? "on screen before the restart" : ran ? "it ran a turn in this run" : "from before the restart, not on screen then"})`,
  );
  return !before && !ran;
}

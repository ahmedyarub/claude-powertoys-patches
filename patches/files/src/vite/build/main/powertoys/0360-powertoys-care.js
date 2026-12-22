// ---------------------------------------------------------------------------------------------
// Powertoys (local addition): looking after the app itself.
//
// - Feature health: the page (mainView/0004-powertoys-panels.js) checks once per start, while idle,
//   that everything it hooks into is still there, and reports here. The result is kept in health.json;
//   a repair session starts in this build's source folder with what is missing.
// - Memory guard: Windows ends programs without a word once committed memory reaches its limit. The
//   reading is one system call (about 4 microseconds, measured 2026-12-21), so it is polled; the list
//   of processes (about 0.3 s, in PowerShell) is read only when the panel opens or the warning shows.
// ---------------------------------------------------------------------------------------------

// --- Feature health ----------------------------------------------------------------------------
const POWERTOYS_HEALTH_FILE = "health.json";
let powertoysHealthNow = null; // this run's report: { version, at, ms, checks: [{ id, feature, state, detail }] }
function powertoysHealthReport(report) {
  let checks = (Array.isArray(report?.checks) ? report.checks : [])
    .filter((check) => typeof check?.id === "string" && ["ok", "missing", "untested"].includes(check.state))
    .map((check) => ({ id: check.id, feature: String(check.feature ?? check.id), state: check.state, detail: String(check.detail ?? "").slice(0, 2000) }));
  let before = powertoysReadJson(POWERTOYS_HEALTH_FILE, null);
  powertoysHealthNow = { version: electron.app.getVersion(), at: Date.now(), ms: Number(report?.ms) || 0, checks };
  powertoysWriteJson(POWERTOYS_HEALTH_FILE, powertoysHealthNow);
  let missing = checks.filter((check) => check.state === "missing");
  let known = new Set((before?.checks ?? []).filter((check) => check.state === "missing").map((check) => check.id));
  powertoysLog(
    `health: ${checks.filter((check) => check.state === "ok").length} of ${checks.length} hooks found, ${missing.length} missing, in ${powertoysHealthNow.ms.toFixed(1)} ms of page time` +
      (missing.length ? `: ${missing.map((check) => `${check.id}${known.has(check.id) ? "" : " (new)"}`).join(", ")}` : ""),
  );
  return powertoysHealthNow;
}
function powertoysHealthMissing() {
  return (powertoysHealthNow?.checks ?? []).filter((check) => check.state === "missing");
}
/** What a repair session is told: what is missing, how it was looked for, and where the code is. */
function powertoysRepairPrompt(health) {
  let missing = (health?.checks ?? []).filter((check) => check.state === "missing");
  return [
    `Some Powertoys features of this Claude Desktop build (${health?.version ?? electron.app.getVersion()}) no longer find what they hook into on the claude.ai page:`,
    "",
    ...missing.map((check) => `- ${check.feature} (check "${check.id}"): ${check.detail || "not found"}`),
    "",
    "The checks are in src/vite/build/mainView/0004-powertoys-panels.js (healthChecks) and the features in src/vite/build/mainView/0003-powertoys-page.js.",
    "Lines starting with \"[powertoys] page:\" in %LOCALAPPDATA%\\Claude\\logs\\main.log say what each one saw.",
    "Find out what the page has now, fix each feature and its check, then build and test. Say which ones you could not confirm in the running app.",
  ].join("\n");
}
async function powertoysRepairSession() {
  let root = powertoysSourceRoot();
  if (!root) {
    throw Error("This build does not run from its source folder, so there is nothing to repair it in");
  }
  if (powertoysHealthMissing().length === 0) {
    throw Error("Nothing is missing");
  }
  return powertoysNewSession({ folder: root, title: "Repair Powertoys features", text: powertoysRepairPrompt(powertoysHealthNow) });
}

// --- Memory guard --------------------------------------------------------------------------------
/** Windows' committed memory in GB: { used, limit, percent }; null where the system does not report it. */
function powertoysCommit() {
  let memory = process.getSystemMemoryInfo();
  // On Windows Electron's "swap" figures are the commit limit and what is left of it (checked against
  // Win32_OperatingSystem's TotalVirtualMemorySize and FreeVirtualMemory).
  if (process.platform !== "win32" || !(memory.swapTotal > 0)) {
    return null;
  }
  let gb = (kilobytes) => kilobytes / 1048576;
  let used = memory.swapTotal - memory.swapFree;
  return { used: gb(used), limit: gb(memory.swapTotal), percent: (used / memory.swapTotal) * 100 };
}
/**
 * Whether to warn now, from the last state: once when the level is reached, and again only after it has
 * been at least 5 points below.
 */
function powertoysMemoryStep(warned, percent, level) {
  if (!(level > 0)) {
    return { warned: false, warn: false };
  }
  if (!warned && percent >= level) {
    return { warned: true, warn: true };
  }
  return { warned: warned && percent > level - 5, warn: false };
}
let powertoysMemoryWarned = false;
function powertoysMemoryTick() {
  let commit = powertoysCommit();
  if (!commit) {
    return;
  }
  let step = powertoysMemoryStep(powertoysMemoryWarned, commit.percent, Number(powertoysSetting("memoryWarnPercent")) || 0);
  powertoysMemoryWarned = step.warned;
  if (step.warn) {
    powertoysMemoryWarn(commit).catch((caught) => powertoysWarn(`memory: the warning failed: ${caught.message}`));
  }
}
async function powertoysMemoryWarn(commit) {
  let report = await powertoysMemoryReport();
  let top = report.programs.slice(0, 3).map((program) => `${program.name} ${program.gb.toFixed(1)} GB`).join(", ");
  powertoysLog(`memory: ${commit.used.toFixed(1)} of ${commit.limit.toFixed(1)} GB committed (${Math.round(commit.percent)}%); most: ${top}`);
  let idle = report.sessions.filter((session) => session.idle);
  electronNotificationBackend.show(
    {
      title: `Memory ${Math.round(commit.percent)}% committed (${commit.used.toFixed(0)} of ${commit.limit.toFixed(0)} GB)`,
      body: `At 100% Windows starts ending programs. Most: ${top}.${idle.length ? ` ${idle.length} idle session${idle.length === 1 ? "" : "s"} could be paused.` : ""}`,
      tag: "powertoys-memory",
      data: { type: "generic" },
      actions: [{ type: "memory", text: "Show what uses it" }],
    },
    (interaction) => {
      if (interaction?.action === "click" || interaction?.action === "action") {
        powertoysCommandMainView({ type: "openPanel", panel: "memory" });
      }
    },
  );
}
/** Every process: { id, parent, name, bytes, command }. */
async function powertoysProcesses() {
  let script =
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,PrivatePageCount,CommandLine | " +
    "ForEach-Object { [pscustomobject]@{ id = $_.ProcessId; parent = $_.ParentProcessId; name = $_.Name; bytes = $_.PrivatePageCount; " +
    "command = $(if ($_.Name -eq 'claude.exe') { $_.CommandLine } else { '' }) } } | ConvertTo-Json -Compress";
  let out = await powertoysExec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { timeout: 20000 });
  return [].concat(JSON.parse(out));
}
/**
 * Adds processes up: by program name, and by Claude Code session (its process, found by the session id on
 * its command line, with everything that process started). cliIds: { cliSessionId: sessionId }.
 */
function powertoysMemoryOf(processes, cliIds) {
  let children = new Map();
  for (let each of processes) {
    children.set(each.parent, [...(children.get(each.parent) ?? []), each]);
  }
  let programs = new Map();
  for (let each of processes) {
    let program = programs.get(each.name) ?? { name: each.name, bytes: 0, count: 0 };
    program.bytes += Number(each.bytes) || 0;
    program.count += 1;
    programs.set(each.name, program);
  }
  let sessions = new Map();
  for (let each of processes) {
    let cliId = /--(?:resume|session-id)[ =]"?([0-9a-f]{8}-[0-9a-f-]{27})/i.exec(each.command ?? "")?.[1];
    let sessionId = cliId && cliIds[cliId];
    if (!sessionId) {
      continue;
    }
    let total = sessions.get(sessionId) ?? { sessionId, bytes: 0, count: 0 };
    let seen = new Set();
    let stack = [each];
    while (stack.length) {
      let current = stack.pop();
      if (seen.has(current.id)) {
        continue;
      }
      seen.add(current.id);
      total.bytes += Number(current.bytes) || 0;
      total.count += 1;
      stack.push(...(children.get(current.id) ?? []));
    }
    sessions.set(sessionId, total);
  }
  let largest = (left, right) => right.bytes - left.bytes;
  return { programs: [...programs.values()].sort(largest), sessions: [...sessions.values()].sort(largest) };
}
async function powertoysMemoryReport() {
  let cliIds = {};
  for (let record of powertoysSessionManager()?.sessions.values() ?? []) {
    if (record.cliSessionId) {
      cliIds[record.cliSessionId] = record.sessionId;
    }
  }
  let { programs, sessions } = powertoysMemoryOf(await powertoysProcesses(), cliIds);
  let gb = (bytes) => bytes / 1073741824;
  return {
    commit: powertoysCommit(),
    programs: programs.slice(0, 12).map(({ name, bytes, count }) => ({ name, count, gb: gb(bytes) })),
    sessions: sessions.map(({ sessionId, bytes, count }) => {
      let view = powertoysSessionViews.get(sessionId);
      return { sessionId, title: view ? powertoysSessionTitle(view) : sessionId, count, gb: gb(bytes), idle: powertoysCanPause(sessionId) };
    }),
  };
}
/**
 * A session whose process can go without losing anything: the app's own rule for what keeps one alive (a turn, a
 * background task, a loop or cron job, a phone using it), and nothing waiting for an answer, and not on screen.
 * Remote Control alone (rc_user, rc_policy) does not keep it: its next message starts it again.
 */
function powertoysCanPause(sessionId) {
  let manager = powertoysSessionManager();
  let record = manager?.sessions.get(sessionId);
  let view = powertoysSessionViews.get(sessionId);
  if (!record?.query || record.isStopping || !view || view.turnRunning || powertoysNeedsYou(view) || powertoysSessionsOnScreen().includes(sessionId)) {
    return false;
  }
  let hold = manager.evictionHolds.evictionHold(record, "pressure");
  return hold === null || /^rc_(?:user|policy)/.test(hold);
}
/** Ends idle sessions' processes as an app quit does; the next message starts each one again. */
async function powertoysPauseSessions(sessionIds) {
  let paused = [];
  for (let sessionId of Array.isArray(sessionIds) ? sessionIds.map(String) : []) {
    if (!powertoysCanPause(sessionId)) {
      powertoysLog(`memory: ${sessionId} kept running (it is working, waiting for you or on screen)`);
      continue;
    }
    // "app_quit", not "user": a user stop archives its Remote Control session on claude.ai (0351).
    await powertoysSessionManager().stopSession(sessionId, "app_quit");
    paused.push(sessionId);
  }
  powertoysLog(`memory: paused ${paused.length} idle session(s)`);
  return paused;
}

/** What the status bar adds for the app as a whole (powertoysStatusInfo). */
function powertoysSystemInfo() {
  let commit = powertoysSetting("memoryGuard") ? powertoysCommit() : null;
  return {
    // Whole numbers: the status row is redrawn only when what it shows changes.
    memory: commit ? { used: Math.round(commit.used), limit: Math.round(commit.limit), percent: Math.round(commit.percent) } : null,
    broken: powertoysHealthMissing().length,
    blocked: powertoysBlockedCount(),
  };
}
function powertoysStartCare() {
  setInterval(() => {
    if (powertoysSetting("memoryGuard")) {
      powertoysMemoryTick();
    }
  }, 15000).unref();
}
try {
  powertoysHandle("healthReport", (event, report) => powertoysHealthReport(report));
  powertoysHandle("health", () => powertoysHealthNow);
  powertoysHandle("repairSession", () => powertoysRepairSession());
  powertoysHandle("memoryReport", () => powertoysMemoryReport());
  powertoysHandle("pauseSessions", (event, sessionIds) => powertoysPauseSessions(sessionIds));
} catch (caught) {
  logger.error("[powertoys] registering the care IPC failed: %o", caught);
}

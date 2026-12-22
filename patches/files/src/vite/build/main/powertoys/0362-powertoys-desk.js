// ---------------------------------------------------------------------------------------------
// Powertoys (local addition): what needs a hand, in one place each (the panels in mainView/0004).
//
// - Timed queue: a queued prompt can wait for a time, or for the 5-hour limit to reset (sendAt, onReset on
//   its queue.json item). Untimed prompts go before it; one whose time passed while the app was closed goes
//   once it is open again.
// - MCP servers that failed in the running sessions, with the reason and what brings them back.
// - Blocked actions: steps auto mode or a safety check refused, and files Windows Application Control blocked.
// - Loose ends: uncommitted changes, unpushed commits and draft PRs in the sessions' projects.
// - Model comparison: one prompt on two models, each in its own worktree from the same commit.
// Everything here runs when its panel is opened, except one timer for the queue (only while a timed prompt
// waits) and a read of the last 2 MB of a transcript, in the worker, when a turn ends.
// ---------------------------------------------------------------------------------------------

/** Runs `job` on every item, at most `limit` at a time, keeping the order. */
async function powertoysEach(items, limit, job) {
  let results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        let index = next++;
        results[index] = await job(items[index]);
      }
    }),
  );
  return results;
}
const powertoysTitleOf = (sessionId) => {
  let view = powertoysSessionViews.get(sessionId);
  return view ? powertoysSessionTitle(view) : "";
};

// --- Timed queue -----------------------------------------------------------------------------------
/** "14:30" (today, else tomorrow), "2026-12-24 08:00", "45m", "2h", "1h30m" -> ms; throws on anything else. */
function powertoysParseWhen(text, now = Date.now()) {
  let value = String(text ?? "").trim().toLowerCase();
  let span = /^(?=\d)(?:(\d{1,3})\s*h)?\s*(?:(\d{1,4})\s*m(?:in)?)?$/.exec(value);
  if (span && (span[1] || span[2])) {
    return now + ((Number(span[1]) || 0) * 60 + (Number(span[2]) || 0)) * 60000;
  }
  let clock = /^(?:(\d{4})-(\d{2})-(\d{2})[ t]+)?(\d{1,2}):(\d{2})$/.exec(value);
  if (clock && Number(clock[4]) < 24 && Number(clock[5]) < 60) {
    let at = new Date(now);
    if (clock[1]) {
      at.setFullYear(Number(clock[1]), Number(clock[2]) - 1, Number(clock[3]));
    }
    at.setHours(Number(clock[4]), Number(clock[5]), 0, 0);
    if (!clock[1] && at.getTime() <= now) {
      at.setDate(at.getDate() + 1);
    }
    if (at.getTime() > now) {
      return at.getTime();
    }
    throw Error("That time has passed");
  }
  throw Error('Write a time as 14:30, 2026-12-24 08:00, 45m or 2h');
}
/** When the 5-hour limit resets, plus a minute; throws when the plan reports none. */
async function powertoysLimitReset() {
  let at = Date.parse((await powertoysPlanUsage())?.fiveHour?.resetsAt ?? "");
  if (!(at > Date.now())) {
    throw Error("The plan reports no 5-hour reset time now");
  }
  return at + 60000;
}
/** when: "reset", a time (powertoysParseWhen), or "" to send at the next chance. Item null: queue `text` as a new one. */
async function powertoysQueueAt(sessionId, itemId, when, text) {
  let onReset = when === "reset";
  let sendAt = onReset ? await powertoysLimitReset() : when ? powertoysParseWhen(when) : 0;
  let queue = itemId
    ? powertoysQueueChange(sessionId, "when", { id: itemId, sendAt, onReset })
    : powertoysQueueChange(sessionId, "add", text, undefined, { sendAt, onReset });
  powertoysLog(`prompt queue: a prompt for ${sessionId} ${sendAt ? `waits until ${new Date(sendAt).toISOString()}${onReset ? " (the 5-hour limit's reset)" : ""}` : "goes at the next chance"}`);
  if (!sendAt) {
    powertoysSendQueued(sessionId, "its time was taken off").catch((caught) => powertoysWarn(`prompt queue: ${caught.message}`));
  }
  return { queue, sendAt };
}
/** The next item to send: the first with no time, or whose time has come. */
function powertoysNextQueued(list, now = Date.now()) {
  return list.find((item) => !(item.sendAt > now)) ?? null;
}
let powertoysQueueTimer = null;
function powertoysArmQueue() {
  clearTimeout(powertoysQueueTimer);
  powertoysQueueTimer = null;
  let times = Object.values(powertoysPromptQueue()).flatMap((list) => list.map((item) => item.sendAt).filter((at) => at > 0));
  if (times.length) {
    // At most a minute at a time: the computer may sleep, and an overdue one waits for its session's turn.
    powertoysQueueTimer = setTimeout(() => powertoysQueueTick().catch((caught) => powertoysWarn(`prompt queue: ${caught.message}`)), Math.max(1000, Math.min(60000, Math.min(...times) - Date.now())));
    powertoysQueueTimer.unref();
  }
}
async function powertoysQueueTick() {
  try {
    for (let [sessionId, list] of Object.entries(powertoysPromptQueue())) {
      let due = list.find((item) => item.sendAt > 0 && item.sendAt <= Date.now());
      if (!due || !powertoysSessionViews.has(sessionId)) {
        continue;
      }
      let limit = due.onReset ? (await powertoysPlanUsage())?.fiveHour : null;
      let reset = Date.parse(limit?.resetsAt ?? "");
      if (limit?.percent >= 100 && reset > Date.now()) {
        powertoysLog(`prompt queue: the 5-hour limit is still used up; the prompt for ${sessionId} waits until ${new Date(reset + 60000).toISOString()}`);
        powertoysQueueChange(sessionId, "when", { id: due.id, sendAt: reset + 60000, onReset: true });
        continue;
      }
      await powertoysSendQueued(sessionId, "its time came");
    }
  } finally {
    powertoysArmQueue();
  }
}

// --- MCP servers -------------------------------------------------------------------------------------
/** The person's own servers: { [name]: { command, host, port } }; nothing else is read from the file. */
function powertoysMcpConfigs() {
  let file = powertoysPath.join(powertoysOs.homedir(), ".claude.json");
  let config = JSON.parse(powertoysFs.readFileSync(file, "utf8"));
  let result = {};
  for (let servers of [...Object.values(config.projects ?? {}).map((project) => project?.mcpServers), config.mcpServers]) {
    for (let [name, server] of Object.entries(servers ?? {})) {
      let url = null;
      try {
        url = server.url ? new URL(server.url) : null;
      } catch {}
      result[name] = { command: powertoysPath.basename(String(server.command ?? "")).replace(/\.exe$/i, "").toLowerCase(), host: url?.hostname ?? "", port: url?.port ?? "" };
    }
  }
  return result;
}
/** What to do about a failed server: { kind: "wsl" | "start" | "signIn" | "reconnect", hint }. */
function powertoysMcpFix(status, error, config) {
  let text = String(error ?? "");
  if (config?.command === "docker") {
    return { kind: "wsl", hint: "It runs in Docker inside WSL, which stops when idle." };
  }
  if (/^(?:127\.0\.0\.1|localhost|\[::1\])$/.test(config?.host ?? "") && /ECONNREFUSED|unable to connect|fetch failed/i.test(text)) {
    return { kind: "start", hint: `Nothing answers on port ${config.port} of this computer: start its program, then reconnect.` };
  }
  if (status === "needs-auth" || /\b40[013]\b|unauthori[sz]ed|authorization|bad credentials/i.test(text)) {
    return { kind: "signIn", hint: "It refused the sign-in: reconnecting only helps once its sign-in or token is fixed (type /mcp in the session)." };
  }
  return { kind: "reconnect", hint: "" };
}
/** [{ name, error, status, fix, hint, sessions: [{ sessionId, title }] }], the servers that failed, most sessions first. */
function powertoysMcpFailures() {
  let configs = powertoysMcpConfigs();
  let failures = new Map();
  for (let record of powertoysSessionManager()?.sessions.values() ?? []) {
    if (!record.query) {
      continue;
    }
    for (let server of record.sdkMcpServers ?? []) {
      if (server.status !== "failed" && server.status !== "needs-auth") {
        continue;
      }
      let entry = failures.get(server.name) ?? { name: server.name, status: server.status, error: "", sessions: [] };
      entry.error ||= String(server.error ?? "").slice(0, 600);
      entry.sessions.push({ sessionId: record.sessionId, title: powertoysTitleOf(record.sessionId) });
      failures.set(server.name, entry);
    }
  }
  return [...failures.values()]
    .map((entry) => {
      let { kind, hint } = powertoysMcpFix(entry.status, entry.error, configs[entry.name]);
      return { ...entry, fix: kind, hint };
    })
    .sort((left, right) => right.sessions.length - left.sessions.length);
}
/** Boots the WSL distro Docker runs in and waits until Docker answers. */
async function powertoysStartWslDocker() {
  let distro = String(powertoysSetting("dockerWslDistro") || "Ubuntu");
  await powertoysExec("wsl.exe", ["-d", distro, "-e", "/bin/true"], { timeout: 60000 });
  let last = null;
  for (let deadline = Date.now() + 30000; Date.now() < deadline; await new Promise((resolve) => setTimeout(resolve, 1000))) {
    try {
      let version = await powertoysExec("docker", ["version", "--format", "{{.Server.Version}}"], { timeout: 10000 });
      powertoysLog(`mcp: WSL ${distro} is up, Docker ${version.trim()} answers`);
      return;
    } catch (caught) {
      last = caught;
    }
  }
  throw Error(`WSL (${distro}) started but Docker did not answer within 30 s: ${last?.message ?? "no reason given"}`);
}
/** Reconnects a server in every session where it failed: [{ sessionId, title, error }] (error "" when it connected). */
async function powertoysMcpReconnect(name) {
  let failure = powertoysMcpFailures().find((entry) => entry.name === name);
  if (!failure) {
    return [];
  }
  if (failure.fix === "wsl") {
    await powertoysStartWslDocker();
  }
  let manager = powertoysSessionManager();
  let results = await powertoysEach(failure.sessions, 3, async ({ sessionId, title }) => {
    let outcome = await manager.mcpRetryConnection(sessionId, name).catch((caught) => ({ error: caught.message }));
    let now = manager.sessions.get(sessionId)?.sdkMcpServers?.find((server) => server.name === name);
    let error = outcome?.queued ? "waits for the session's turn to end" : outcome?.error || (now?.status === "failed" ? now.error || "it failed again" : "");
    return { sessionId, title, error: String(error).slice(0, 600) };
  });
  powertoysLog(`mcp: reconnected ${name} in ${results.filter((result) => !result.error).length} of ${results.length} session(s)${results.some((result) => result.error) ? `; ${results.find((result) => result.error).error}` : ""}`);
  return results;
}

// --- Blocked actions ---------------------------------------------------------------------------------
const POWERTOYS_BLOCKED_FILE = "blocked.json"; // { seenAt }: when the panel was last opened
let powertoysBlockedSeen = null;
let powertoysBlockedNew = 0; // steps blocked since then, from turns that ended in this run
let powertoysAppControlCache = { mtimeMs: 0, events: [] };
function powertoysBlockedSeenAt() {
  powertoysBlockedSeen ??= Number(powertoysReadJson(POWERTOYS_BLOCKED_FILE, {})?.seenAt) || POWERTOYS_STARTED_AT;
  return powertoysBlockedSeen;
}
/** Files Application Control blocked (the relay extension reads them from Windows' log), newest first. */
function powertoysAppControlEvents() {
  let file = powertoysFile(powertoysPath.join("mobile", "appcontrol.json"));
  let stat = powertoysFs.statSync(file, { throwIfNoEntry: false });
  if (!stat) {
    return [];
  }
  if (stat.mtimeMs !== powertoysAppControlCache.mtimeMs) {
    let seen = new Set();
    // Windows logs one block as two events (3033 and 3077) for one file and program.
    let events = (powertoysReadJson(powertoysPath.join("mobile", "appcontrol.json"), {})?.events ?? []).filter((event) => {
      let key = `${event.file}|${event.process}|${String(event.at).slice(0, 16)}`;
      return !seen.has(key) && seen.add(key);
    });
    powertoysAppControlCache = { mtimeMs: stat.mtimeMs, events };
  }
  return powertoysAppControlCache.events;
}
function powertoysBlockedCount() {
  return powertoysBlockedNew + powertoysAppControlEvents().filter((event) => Date.parse(event.at) > powertoysBlockedSeenAt()).length;
}
async function powertoysBlockedAfterTurn(sessionId) {
  let cliSessionId = powertoysSessionManager()?.sessions.get(sessionId)?.cliSessionId;
  if (!cliSessionId) {
    return;
  }
  let since = Math.max(powertoysBlockedSeenAt(), powertoysTurnStartedAt.get(sessionId) ?? POWERTOYS_STARTED_AT);
  let steps = (await powertoysTranscripts("denied", { cliSessionIds: [cliSessionId], since }))[cliSessionId] ?? [];
  if (steps.length) {
    powertoysBlockedNew += steps.length;
    powertoysLog(`blocked actions: ${steps.length} in the turn of ${sessionId} that just ended (${steps[0].by}: ${steps[0].reason || "no reason given"})`);
  }
}
/** { steps: [{ sessionId, title, at, by, reason, tool, input }], files: [...] } of the last 2 days. */
async function powertoysBlocked() {
  let since = Date.now() - 2 * 86400000;
  let ids = new Map();
  for (let record of powertoysSessionManager()?.sessions.values() ?? []) {
    if (record.cliSessionId && (record.lastActivityAt ?? 0) > since) {
      ids.set(record.cliSessionId, record.sessionId);
    }
  }
  let found = await powertoysTranscripts("denied", { cliSessionIds: [...ids.keys()], since });
  let steps = Object.entries(found)
    .flatMap(([cliSessionId, list]) => list.map((step) => ({ ...step, sessionId: ids.get(cliSessionId), title: powertoysTitleOf(ids.get(cliSessionId)) })))
    .sort((left, right) => right.at - left.at);
  let files = powertoysAppControlEvents().map((event) => ({ ...event, at: Date.parse(event.at) || 0, title: event.sessionId ? powertoysTitleOf(event.sessionId) : "" }));
  powertoysWriteJson(POWERTOYS_BLOCKED_FILE, { seenAt: Date.now() });
  powertoysBlockedSeen = Date.now();
  powertoysBlockedNew = 0;
  return { steps: steps.slice(0, 100), files };
}

// --- Loose ends ----------------------------------------------------------------------------------------
/** { branch, ahead, dirty } from `git status --porcelain=v2 --branch`. */
function powertoysParseStatus(out) {
  let lines = out.split("\n").filter(Boolean);
  return {
    branch: /^# branch\.head (.+)$/m.exec(out)?.[1] ?? "",
    dirty: lines.filter((line) => !line.startsWith("#")).length,
  };
}
/** Local sessions' folders, each with the session that used it last. */
function powertoysSessionFolders() {
  let folders = new Map();
  for (let record of powertoysSessionManager()?.sessions.values() ?? []) {
    let folder = powertoysWindowsPath(String(record.worktreePath || record.cwd || ""));
    if (!/^[A-Za-z]:\\/.test(folder) || record.sshConfig || record.wslConfig || /\\scratch-workspaces\\/i.test(folder)) {
      continue;
    }
    let key = folder.toLowerCase();
    let at = record.lastActivityAt ?? 0;
    if (!folders.has(key) || folders.get(key).at < at) {
      folders.set(key, { folder, sessionId: record.sessionId, at });
    }
  }
  return [...folders.values()].filter((each) => powertoysFs.existsSync(each.folder));
}
/** Open draft PRs of every signed-in GitHub account: { list, errors }. */
async function powertoysDraftPrs() {
  let accounts = JSON.parse(await powertoysExec("gh", ["auth", "status", "--json", "hosts"])).hosts?.["github.com"] ?? [];
  let errors = [];
  let lists = await powertoysEach(accounts.filter((account) => account.state === "success"), 3, async ({ login }) => {
    try {
      let token = (await powertoysExec("gh", ["auth", "token", "--user", login])).trim();
      let out = await powertoysExec("gh", ["search", "prs", "--author=@me", "--state=open", "--draft", "--limit", "50", "--json", "number,title,url,repository,updatedAt"], {
        env: { ...process.env, GH_TOKEN: token },
        timeout: 30000,
      });
      return JSON.parse(out).map((pr) => ({ repo: pr.repository?.nameWithOwner ?? "", number: pr.number, title: pr.title, url: pr.url, at: Date.parse(pr.updatedAt) || 0 }));
    } catch (caught) {
      errors.push(`GitHub as ${login}: ${caught.message}`);
      return [];
    }
  });
  let byUrl = new Map(lists.flat().map((pr) => [pr.url, pr]));
  return { list: [...byUrl.values()].sort((left, right) => right.at - left.at), errors };
}
/** { changes: [{ folder, branch, dirty, session }], unpushed: [{ folder, commits: [{ hash, title, at }], count, session }], drafts, errors } */
async function powertoysLooseEnds() {
  let startedAt = Date.now();
  let errors = [];
  let git = (folder, ...args) => powertoysExec("git", ["--no-optional-locks", "-C", folder, ...args], { timeout: 20000 });
  // One entry per working tree: the session that used it last.
  let trees = new Map();
  await powertoysEach(powertoysSessionFolders(), 6, async (each) => {
    let out;
    try {
      out = await git(each.folder, "rev-parse", "--show-toplevel", "--git-common-dir");
    } catch (caught) {
      // A folder that is no repository has no loose ends; anything else is said.
      if (!/not a git repository/i.test(caught.message)) {
        errors.push(`${each.folder}: ${caught.message}`);
      }
      return;
    }
    let [top, common] = out.trim().split(/\r?\n/);
    let root = powertoysWindowsPath(top);
    let repository = powertoysWindowsPath(powertoysPath.resolve(each.folder, common)).toLowerCase();
    let known = trees.get(root.toLowerCase());
    if (!known || known.at < each.at) {
      trees.set(root.toLowerCase(), { root, repository, sessionId: each.sessionId, at: each.at });
    }
  });
  let session = (sessionId) => ({ sessionId, title: powertoysTitleOf(sessionId) });
  let list = [...trees.values()].sort((left, right) => right.at - left.at);
  let repositories = [...new Map(list.toReversed().map((tree) => [tree.repository, tree])).values()].reverse();
  let [changes, unpushed, drafts] = await Promise.all([
    powertoysEach(list, 6, async (tree) => {
      try {
        let { branch, dirty } = powertoysParseStatus(await git(tree.root, "status", "--porcelain=v2", "--branch"));
        return dirty ? { folder: tree.root, branch, dirty, session: session(tree.sessionId) } : null;
      } catch (caught) {
        errors.push(`${tree.root}: ${caught.message}`);
        return null;
      }
    }),
    // Commits are the repository's, whichever of its worktrees is looked at.
    powertoysEach(repositories, 6, async (tree) => {
      try {
        if (!(await git(tree.root, "remote")).trim()) {
          return null;
        }
        let commits = (await git(tree.root, "log", "--branches", "--not", "--remotes", "--source", "--max-count=200", "--format=%h%x09%S%x09%ct%x09%s"))
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            let [hash, source, at, ...title] = line.split("\t");
            return { hash, branch: source.replace(/^refs\/heads\//, ""), at: Number(at) * 1000, title: title.join("\t") };
          });
        return commits.length ? { folder: tree.root, count: commits.length, commits: commits.slice(0, 5), branches: [...new Set(commits.map((commit) => commit.branch))], session: session(tree.sessionId) } : null;
      } catch (caught) {
        errors.push(`${tree.root}: ${caught.message}`);
        return null;
      }
    }),
    powertoysDraftPrs().catch((caught) => ({ list: [], errors: [`GitHub: ${caught.message}`] })),
  ]);
  let result = {
    changes: changes.filter(Boolean),
    unpushed: unpushed.filter(Boolean),
    drafts: drafts.list.map((pr) => {
      let view = powertoysSessionsOfPr(pr.repo, pr.number)[0];
      return { ...pr, session: view ? session(view.sessionId) : null };
    }),
    errors: [...errors, ...drafts.errors],
  };
  powertoysLog(`loose ends: ${list.length} working tree(s), ${result.changes.length} with changes, ${result.unpushed.length} with unpushed commits, ${result.drafts.length} draft PR(s), ${result.errors.length} error(s), ${Date.now() - startedAt} ms`);
  return result;
}

// --- Model comparison ----------------------------------------------------------------------------------
const POWERTOYS_COMPARE_FILE = "comparisons.json"; // [{ id, at, folder, text, runs: [{ model, sessionId, folder, base, startedAt, endedAt }] }]
function powertoysComparisons() {
  let list = powertoysReadJson(POWERTOYS_COMPARE_FILE, []);
  return (Array.isArray(list) ? list : []).filter((each) => typeof each?.id === "string" && Array.isArray(each.runs));
}
/** Starts `text` on each model, in a worktree of `folder` each, and shows the two side by side. */
async function powertoysCompareModels(folder, text, models) {
  let cwd = powertoysWindowsPath(String(folder ?? ""));
  let picked = [...new Set((Array.isArray(models) ? models : []).map(powertoysPickModel))];
  if (picked.length !== 2) {
    throw Error("Pick two different models");
  }
  await powertoysExec("git", ["-C", cwd, "rev-parse", "HEAD"]).catch(() => {
    throw Error(`${cwd} is not a git repository with a commit, so the models cannot get a copy of it each`);
  });
  let comparison = { id: `${Date.now().toString(36)}`, at: Date.now(), folder: cwd, text: String(text ?? "").trim(), runs: [] };
  for (let model of picked) {
    let title = `${model}: ${comparison.text.replace(/\s+/g, " ").slice(0, 50)}`;
    let startedAt = Date.now();
    let started = await powertoysNewSession({ folder: cwd, text: comparison.text, worktree: true, model, title });
    let record = powertoysSessionManager().sessions.get(started.sessionId);
    let tree = powertoysWindowsPath(record?.worktreePath || started.cwd);
    if (tree.toLowerCase() === cwd.toLowerCase()) {
      throw Error(`${model} started in ${cwd} itself, not in a worktree: stop that session, the comparison was not kept`);
    }
    let base = (await powertoysExec("git", ["-C", tree, "rev-parse", "HEAD"])).trim();
    comparison.runs.push({ model, sessionId: started.sessionId, folder: tree, base, startedAt, endedAt: 0 });
    // Saved after each start: a second start that fails leaves the first one listed.
    powertoysWriteJson(POWERTOYS_COMPARE_FILE, [comparison, ...powertoysComparisons().filter((each) => each.id !== comparison.id)].slice(0, 30));
  }
  powertoysLog(`model comparison ${comparison.id}: ${picked.join(" and ")} in ${cwd}, from ${comparison.runs.map((run) => run.base.slice(0, 8)).join(" and ")}`);
  await powertoysApplyLayout({ primary: comparison.runs[0].sessionId, splits: [comparison.runs[1].sessionId] }, "model comparison");
  return comparison;
}
/** A run ended its first turn: its time. */
function powertoysNoteComparisonTurn(sessionId) {
  let list = powertoysComparisons();
  let run = list.flatMap((each) => each.runs).find((each) => each.sessionId === sessionId && !each.endedAt);
  if (run) {
    run.endedAt = Date.now();
    powertoysWriteJson(POWERTOYS_COMPARE_FILE, list);
  }
}
/** Lines added and removed per file since `base`, new files included. */
async function powertoysChangesSince(folder, base) {
  let git = (...args) => powertoysExec("git", ["--no-optional-locks", "-C", folder, ...args], { timeout: 20000 });
  let files = (await git("diff", "--numstat", "--no-renames", base, "--"))
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      let [added, removed, ...file] = line.split("\t");
      return { file: file.join("\t"), added: Number(added) || 0, removed: Number(removed) || 0 };
    });
  for (let file of (await git("ls-files", "--others", "--exclude-standard", "-z")).split("\0").filter(Boolean)) {
    let bytes = await powertoysFs.promises.readFile(powertoysPath.join(folder, file));
    files.push({ file, added: bytes.includes(0) ? 0 : bytes.toString("utf8").split("\n").filter((line, index, all) => line || index < all.length - 1).length, removed: 0, isNew: true });
  }
  return files;
}
async function powertoysComparisonReport() {
  let comparisons = powertoysComparisons();
  let usage = await powertoysUsage(comparisons.flatMap((each) => each.runs.map((run) => run.sessionId)));
  return powertoysEach(comparisons, 2, async (comparison) => ({
    ...comparison,
    runs: await powertoysEach(comparison.runs, 2, async (run) => {
      let view = powertoysSessionViews.get(run.sessionId);
      let total = usage.sessions?.[run.sessionId]?.total;
      let shared = { ...run, state: view ? powertoysStateOf(view) : "gone", cost: total?.cost ?? 0, output: total?.output ?? 0 };
      try {
        return { ...shared, files: await powertoysChangesSince(run.folder, run.base) };
      } catch (caught) {
        return { ...shared, files: [], error: powertoysFs.existsSync(run.folder) ? caught.message : "its worktree was removed" };
      }
    }),
  }));
}

function powertoysStartDesk() {
  powertoysEvents.on("queue", powertoysArmQueue);
  powertoysArmQueue();
  onClaudeCodeSessionManagerLoaded((manager) => {
    manager.on("queryCompleted", (sessionId) => {
      powertoysNoteComparisonTurn(sessionId);
      powertoysBlockedAfterTurn(sessionId).catch((caught) => powertoysWarn(`blocked actions of ${sessionId}: ${caught.message}`));
    });
  });
}
try {
  powertoysHandle("queueAt", (event, sessionId, itemId, when, text) => powertoysQueueAt(String(sessionId ?? ""), itemId || null, String(when ?? ""), text));
  powertoysHandle("mcpFailures", () => powertoysMcpFailures());
  powertoysHandle("mcpReconnect", (event, name) => powertoysMcpReconnect(String(name ?? "")));
  powertoysHandle("blocked", () => powertoysBlocked());
  powertoysHandle("looseEnds", () => powertoysLooseEnds());
  powertoysHandle("compareModels", (event, folder, text, models) => powertoysCompareModels(folder, text, models));
  powertoysHandle("comparisons", () => powertoysComparisonReport());
  powertoysHandle("comparisonOpen", (event, id) => {
    let comparison = powertoysComparisons().find((each) => each.id === id);
    if (!comparison) {
      throw Error("That comparison is no longer listed");
    }
    return powertoysApplyLayout({ primary: comparison.runs[0].sessionId, splits: comparison.runs.slice(1).map((run) => run.sessionId) }, "model comparison");
  });
  powertoysHandle("availableModels", () => powertoysSessionManager()?.getAvailableCodeModels() ?? []);
} catch (caught) {
  logger.error("[powertoys] registering the desk IPC failed: %o", caught);
}

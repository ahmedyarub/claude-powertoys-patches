// ---------------------------------------------------------------------------------------------
// Powertoys (local addition): what a new session loads.
//
// Connectors, MCP servers, plugins and skills all put text into a session's first request, and every
// reply re-reads it. load-profiles.json says what is left out everywhere and which projects load it:
//   { off: { connectors: [name], servers: [name], plugins: [name], skills: [name], upfront: [name], tools: [name] },
//     projects: [{ folder, on: { connectors: […], … } }] }      folder "" = sessions with no folder
// Anything not listed under "off" loads everywhere, so something newly installed is never hidden.
//
// A session keeps the set it started with (load-sessions.json), so its cached context stays valid. Sessions
// from before this, scheduled tasks and SSH / WSL sessions load everything.
//   - connectors: left out of the start request (ccd-local-sessions-api) and of the page's later updates
//     (ccd-local-session-manager/0013), which never take away one the session already has;
//   - plugins, servers, skills: enabledPlugins, deniedMcpServers and skillOverrides in the session's own
//     settings (ccd-local-session-manager/0016);
//   - upfront: the app's own servers whose tools normally sit in every request. Off, they are found through
//     ToolSearch like any other server's: nothing is lost, the first use takes one lookup;
//   - tools: Claude Code's own tools, denied by name in the session's settings, which takes them out of the request.
// The app starts Claude Code ahead of the first message and hands that process to the session only when its
// options are the same. So the pre-warmed start and the real one both go through powertoysLoadForStart, and
// the set's key is part of the comparison (ccd-local-session-manager/0052): the same set keeps the fast start,
// another project's set never gets in.
// ---------------------------------------------------------------------------------------------
const POWERTOYS_LOAD_KINDS = ["connectors", "servers", "plugins", "skills", "upfront", "tools"];
// Counted over 674 sessions in 60 days (2026-12-21): each of these tools was used in 2% of them or fewer, the four
// in "tools" once altogether (MarkChapter doubles the app's own mark_chapter).
const POWERTOYS_LOAD_TOOLS_OFF = {
  upfront: ["Claude Browser", "visualize", "terminal"],
  tools: ["SuggestPluginInstall", "SuggestSkills", "SearchPlugins", "MarkChapter"],
};
const POWERTOYS_LOAD_DEFAULTS = { off: { ...POWERTOYS_LOAD_TOOLS_OFF }, projects: [] };
const POWERTOYS_LOAD_FILE = "load-profiles.json";
const POWERTOYS_LOAD_SESSIONS_FILE = "load-sessions.json";
const powertoysNames = (list) => (Array.isArray(list) ? list : []).filter((name) => typeof name === "string" && name);
function powertoysCleanLoadProfiles(data) {
  let kinds = (value) => Object.fromEntries(POWERTOYS_LOAD_KINDS.map((kind) => [kind, powertoysNames(value?.[kind])]));
  return {
    off: kinds(data?.off),
    projects: (Array.isArray(data?.projects) ? data.projects : [])
      .filter((project) => typeof project?.folder === "string")
      .map((project) => ({ folder: powertoysWindowsPath(project.folder), on: kinds(project.on) })),
  };
}
let powertoysLoadProfilesCache = null;
function powertoysLoadProfiles() {
  if (!powertoysLoadProfilesCache) {
    let stored = powertoysReadJson(POWERTOYS_LOAD_FILE, null);
    // A file from before "upfront" and "tools" existed gets their defaults once.
    let isOlder = !!stored && !(stored.off?.upfront && stored.off?.tools);
    powertoysLoadProfilesCache = powertoysCleanLoadProfiles(isOlder ? { ...stored, off: { ...POWERTOYS_LOAD_TOOLS_OFF, ...stored.off } } : stored ?? POWERTOYS_LOAD_DEFAULTS);
    if (!stored || isOlder) {
      powertoysWriteJson(POWERTOYS_LOAD_FILE, powertoysLoadProfilesCache);
    }
  }
  return powertoysLoadProfilesCache;
}
/** The project entry for a folder: the deepest one that holds it; "" for a session with no folder. */
function powertoysLoadProject(profiles, folder) {
  let path = powertoysWindowsPath(String(folder ?? "")).toLowerCase();
  if (!path || /\\scratch-workspaces\\/i.test(path)) {
    return profiles.projects.find((project) => project.folder === "") ?? null;
  }
  return (
    profiles.projects
      .filter((project) => project.folder && (path === project.folder.toLowerCase() || path.startsWith(`${project.folder.toLowerCase().replace(/\\$/, "")}\\`)))
      .sort((left, right) => right.folder.length - left.folder.length)[0] ?? null
  );
}
/** What is left out of a session in `folder`: { connectors, servers, plugins, skills }, or null for nothing. */
function powertoysLoadOff(profiles, folder) {
  let on = powertoysLoadProject(profiles, folder)?.on;
  let off = Object.fromEntries(POWERTOYS_LOAD_KINDS.map((kind) => [kind, profiles.off[kind].filter((name) => !on?.[kind].includes(name))]));
  return POWERTOYS_LOAD_KINDS.some((kind) => off[kind].length > 0) ? off : null;
}
function powertoysSetLoad(kind, name, folder, load) {
  if (!POWERTOYS_LOAD_KINDS.includes(kind) || typeof name !== "string" || !name) {
    throw Error(`Unknown item ${kind} ${name}`);
  }
  let next = powertoysCleanLoadProfiles(structuredClone(powertoysLoadProfiles()));
  let without = (list) => list.filter((each) => each !== name);
  if (folder === null) {
    // Everywhere.
    next.off[kind] = load ? without(next.off[kind]) : [...without(next.off[kind]), name];
  } else {
    let path = powertoysWindowsPath(String(folder));
    let project = next.projects.find((each) => each.folder.toLowerCase() === path.toLowerCase());
    if (!project) {
      // A folder inside a listed project starts from what that one loads.
      let parent = path ? powertoysLoadProject(next, path) : null;
      project = powertoysCleanLoadProfiles({ projects: [{ folder: path, on: structuredClone(parent?.on ?? {}) }] }).projects[0];
      next.projects.push(project);
    }
    project.on[kind] = load ? [...without(project.on[kind]), name] : without(project.on[kind]);
  }
  powertoysWriteJson(POWERTOYS_LOAD_FILE, next);
  powertoysLoadProfilesCache = next;
  powertoysLog(`load profiles: ${kind} "${name}" ${load ? "on" : "off"} ${folder === null ? "everywhere" : `in ${folder || "sessions with no folder"}`}`);
  return next;
}

// --- What each session started with ----------------------------------------------------------------
// { sets: { [key]: off }, sessions: { [sessionId]: { set: key, at } } }: many sessions share a set.
let powertoysLoadSessionsCache = null;
function powertoysLoadSessions() {
  if (!powertoysLoadSessionsCache) {
    let stored = powertoysReadJson(POWERTOYS_LOAD_SESSIONS_FILE, {});
    powertoysLoadSessionsCache = { sets: stored?.sets ?? {}, sessions: stored?.sessions ?? {} };
  }
  return powertoysLoadSessionsCache;
}
/** What a session started without, or null. */
function powertoysSessionLoadOff(sessionId) {
  let { sets, sessions } = powertoysLoadSessions();
  return sets[sessions[sessionId]?.set] ?? null;
}
const powertoysLoadKey = (off) => require("node:crypto").createHash("sha256").update(JSON.stringify(off)).digest("hex").slice(0, 12);
function powertoysSaveSessionLoad(sessionId, off) {
  let next = structuredClone(powertoysLoadSessions());
  let known = powertoysSessionManager()?.sessions;
  for (let [id, entry] of Object.entries(next.sessions)) {
    // Pre-warmed sessions nobody used, and deleted ones.
    if (known?.size > 0 && !known.has(id) && Date.now() - entry.at > 7 * 86400000) {
      delete next.sessions[id];
    }
  }
  delete next.sessions[sessionId];
  if (off) {
    let key = powertoysLoadKey(off);
    next.sets[key] = off;
    next.sessions[sessionId] = { set: key, at: Date.now() };
  }
  let used = new Set(Object.values(next.sessions).map((entry) => entry.set));
  next.sets = Object.fromEntries(Object.entries(next.sets).filter(([key]) => used.has(key)));
  powertoysWriteJson(POWERTOYS_LOAD_SESSIONS_FILE, next);
  powertoysLoadSessionsCache = next;
}
const powertoysLoadStarts = new Map(); // sessionId -> what its start asked to leave out (null: nothing), until it spawns
/**
 * For the options of a start, pre-warmed or real (ccd-local-sessions-api): { connectors, append, key }, or null to
 * leave them as they are. `append` ends with one line for Claude, so it can say what to switch on.
 */
function powertoysLoadForStart(request, remote) {
  if (remote || request.scheduledTaskId || !powertoysSetting("loadProfiles")) {
    return null;
  }
  let record = request.sessionId ? powertoysSessionManager()?.sessions.get(request.sessionId) : null;
  // A session that has run keeps its own set; one pre-warmed and not yet used takes its folder's.
  let off =
    record?.cliSessionId && !record.prewarmHidden ? powertoysSessionLoadOff(request.sessionId) : powertoysLoadOff(powertoysLoadProfiles(), request.powertoysFolder ?? request.cwd);
  if (request.sessionId) {
    powertoysLoadStarts.set(request.sessionId, off);
    if (powertoysLoadStarts.size > 200) {
      powertoysLoadStarts.delete(powertoysLoadStarts.keys().next().value);
    }
  }
  if (!off) {
    return null;
  }
  let names = [...off.connectors, ...off.servers, ...off.plugins];
  let note = `Not loaded in this session, to keep it small: ${names.join(", ")}. If the task needs one, tell the person to switch it on in the command palette (Ctrl+Shift+P), "What sessions load".`;
  // The app's own prompt calls the built-in browser's tools "already loaded".
  let onDemand = `The tools of these servers are deferred in this session, also where these instructions call them already loaded: ${off.upfront?.join(", ")}. Fetch the ones you need in one ToolSearch call, then use them as usual.`;
  return {
    connectors: Array.isArray(request.remoteMcpServers) ? request.remoteMcpServers.filter((connector) => !off.connectors.includes(connector?.name)) : request.remoteMcpServers,
    append: [request.systemPromptAppend, names.length ? note : "", off.upfront?.length ? onDemand : ""].filter(Boolean).join("\n\n") || undefined,
    key: powertoysLoadKey(off),
  };
}
Object.defineProperty(exports, "powertoysLoadForStart", { enumerable: true, get: () => powertoysLoadForStart });
/** The page's later connector lists for a session: without what it started without, unless it has it by now. */
function powertoysTrimConnectorUpdate(session, connectors) {
  let off = powertoysSessionLoadOff(session?.sessionId)?.connectors;
  if (!off?.length || !Array.isArray(connectors)) {
    return connectors;
  }
  let has = new Set((session.remoteMcpServersConfig ?? []).map((connector) => connector.uuid));
  return connectors.filter((connector) => has.has(connector?.uuid) || !off.includes(connector?.name));
}
Object.defineProperty(exports, "powertoysTrimConnectorUpdate", { enumerable: true, get: () => powertoysTrimConnectorUpdate });
/**
 * Called when a session's Claude Code process is about to start (never for SSH / WSL): what it leaves out, or
 * null. A session that has run keeps the set it started with, and a fork takes its parent's.
 */
function powertoysLoadForSpawn(sessionId, folder, session, scheduled) {
  let saved = powertoysSessionLoadOff(sessionId);
  let asked = powertoysLoadStarts.get(sessionId);
  powertoysLoadStarts.delete(sessionId);
  if (session?.cliSessionId && !session.prewarmHidden) {
    return saved;
  }
  let off;
  if (session?.forkedFromSessionId) {
    off = powertoysSessionLoadOff(session.forkedFromSessionId);
  } else if (asked !== undefined) {
    off = asked;
  } else {
    off = scheduled || !powertoysSetting("loadProfiles") ? null : powertoysLoadOff(powertoysLoadProfiles(), folder);
  }
  if (off ? !saved || powertoysLoadKey(saved) !== powertoysLoadKey(off) : saved) {
    powertoysSaveSessionLoad(sessionId, off);
  }
  if (off) {
    powertoysLog(`load profiles: ${sessionId} starts without ${POWERTOYS_LOAD_KINDS.map((kind) => `${off[kind]?.length ?? 0} ${kind}`).join(", ")}`);
  }
  return off;
}
Object.defineProperty(exports, "powertoysLoadForSpawn", { enumerable: true, get: () => powertoysLoadForSpawn });
const powertoysPluginFolderNames = new Map(); // folder -> the name in its plugin.json
/** A local plugin is named by its id; one of the account's has an internal id, and its name in its folder. */
function powertoysPluginName(plugin) {
  if (plugin?.source !== "remote" || typeof plugin.sdkPath !== "string") {
    return String(plugin?.id ?? plugin?.name ?? "").split("@")[0];
  }
  if (!powertoysPluginFolderNames.has(plugin.sdkPath)) {
    try {
      let manifest = JSON.parse(powertoysFs.readFileSync(powertoysPath.join(plugin.sdkPath, ".claude-plugin", "plugin.json"), "utf8"));
      powertoysPluginFolderNames.set(plugin.sdkPath, String(manifest.name ?? ""));
    } catch (caught) {
      powertoysWarn(`load profiles: the plugin in ${plugin.sdkPath} loads, its name was not readable: ${caught.message}`);
      return "";
    }
  }
  return powertoysPluginFolderNames.get(plugin.sdkPath);
}
/** The plugins a session is handed, without the ones left out. */
function powertoysTrimPlugins(plugins, off) {
  return off?.plugins.length && Array.isArray(plugins) ? plugins.filter((plugin) => !off.plugins.includes(powertoysPluginName(plugin)) && !off.plugins.includes(plugin?.name)) : plugins;
}
Object.defineProperty(exports, "powertoysTrimPlugins", { enumerable: true, get: () => powertoysTrimPlugins });
/** The session's own settings, with the left-out plugins, servers and skills switched off. */
function powertoysLoadSettings(settings, off, localPlugins) {
  if (!off) {
    return settings;
  }
  // Claude Code also finds plugins by itself: the account's as <name>@synced, installed ones by their full id.
  let ids = [...off.plugins.map((name) => `${name}@synced`), ...(localPlugins ?? []).filter((plugin) => off.plugins.includes(powertoysPluginName(plugin))).map((plugin) => plugin.id)];
  let every = (names, value) => Object.fromEntries(names.map((name) => [name, value]));
  return {
    ...settings,
    enabledPlugins: { ...settings?.enabledPlugins, ...every(ids, false) },
    skillOverrides: { ...settings?.skillOverrides, ...every(off.skills, "off") },
    deniedMcpServers: [...(settings?.deniedMcpServers ?? []), ...off.servers.map((serverName) => ({ serverName }))],
    ...(off.tools?.length && { permissions: { ...settings?.permissions, deny: [...(settings?.permissions?.deny ?? []), ...off.tools] } }),
  };
}
Object.defineProperty(exports, "powertoysLoadSettings", { enumerable: true, get: () => powertoysLoadSettings });
/**
 * Takes the "always in the prompt" mark off the tools of the app's own servers named in off.upfront, before Claude
 * Code lists them. Returns the names of the servers it changed; the caller updates the app's own record of them.
 */
function powertoysDeferUpfront(servers, off) {
  let changed = [];
  for (let name of off?.upfront ?? []) {
    let tools = Object.values(servers?.[name]?.instance?._registeredTools ?? {}).filter((tool) => tool?._meta?.["anthropic/alwaysLoad"]);
    for (let tool of tools) {
      let { "anthropic/alwaysLoad": alwaysLoad, ...meta } = tool._meta;
      tool._meta = meta;
    }
    if (tools.length) {
      changed.push(name);
    }
  }
  return changed;
}
Object.defineProperty(exports, "powertoysDeferUpfront", { enumerable: true, get: () => powertoysDeferUpfront });
/** Everything loads in this session from its next message on (its process starts again). */
async function powertoysLoadEverything(sessionId) {
  let view = powertoysSessionViews.get(sessionId);
  if (!powertoysSessionLoadOff(sessionId)) {
    return { changed: false };
  }
  if (!view || view.turnRunning || powertoysNeedsYou(view)) {
    throw Error("This session is working or waiting for you: try again when its turn is over");
  }
  powertoysSaveSessionLoad(sessionId, null);
  await powertoysSessionManager().stopSession(sessionId, "app_quit");
  powertoysLog(`load profiles: ${sessionId} loads everything from its next message`);
  return { changed: true };
}
/** For the panel: every item there is, whether it loads everywhere and in this session's project. */
function powertoysLoadOverview(sessionId) {
  let profiles = powertoysLoadProfiles();
  let record = sessionId ? powertoysSessionManager()?.sessions.get(sessionId) : null;
  let folder = record ? record.originCwd || record.cwd || "" : null;
  let project = folder === null ? null : powertoysLoadProject(profiles, folder);
  let names = Object.fromEntries(POWERTOYS_LOAD_KINDS.map((kind) => [kind, new Set([...profiles.off[kind], ...profiles.projects.flatMap((each) => each.on[kind])])]));
  let request = powertoysStartTemplates.get("")?.request ?? powertoysReadJson("start-templates.json", {})[""];
  for (let connector of request?.remoteMcpServers ?? []) {
    connector?.name && names.connectors.add(connector.name);
  }
  let isScratch = folder !== null && /\\scratch-workspaces\\/i.test(powertoysWindowsPath(folder));
  return {
    folder: isScratch ? "" : project?.folder ?? folder,
    sessionTrimmed: !!(sessionId && powertoysSessionLoadOff(sessionId)),
    items: POWERTOYS_LOAD_KINDS.flatMap((kind) =>
      [...names[kind]].sort((left, right) => left.localeCompare(right)).map((name) => ({ kind, name, everywhere: !profiles.off[kind].includes(name), project: !!project?.on[kind].includes(name) })),
    ),
  };
}
try {
  powertoysHandle("loadOverview", (event, sessionId) => powertoysLoadOverview(typeof sessionId === "string" ? sessionId : null));
  powertoysHandle("setLoad", (event, kind, name, folder, load) => {
    powertoysSetLoad(kind, name, typeof folder === "string" ? folder : null, load === true);
    return true;
  });
  powertoysHandle("loadEverything", (event, sessionId) => powertoysLoadEverything(String(sessionId ?? "")));
} catch (caught) {
  logger.error("[powertoys] registering the load profile IPC failed: %o", caught);
}

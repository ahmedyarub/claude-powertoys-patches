// Claude Powertoys (Android) bridge: the hot-reloaded extension of the mobile relay (main/powertoys/0358).
// Installed as %APPDATA%\Claude\powertoys\mobile-relay-ext.js; the relay re-requires it when it changes.
//
// The phone runs the desktop's own main-view page: claude.ai in a WebView whose requests all come here
// (x-relay-proxy: 1), with the desktop preload (mainView.js) loaded into it. The preload's IPC is carried
// to this process and handled as if the desktop's main view had sent it:
//   GET  /ipc/boot        preload arguments, platform, the page's non-HttpOnly claude.ai cookies
//   GET  /ipc/preload.js  the desktop main-view preload bundle
//   POST /ipc/invoke      { channel, args } -> { ok, value } | { ok: false, error }
//   POST /ipc/send        { channel, args }
//   POST /ipc/sendSync    { channel, args } -> { value }
//   GET  /ipc/events      SSE of every message the main process sends to the main view
//   *    (x-relay-proxy)  the request as-is to claude.ai with the desktop session, streamed back
// Values cross as JSON with tags for what JSON lacks (bytes, undefined, dates, errors, maps, sets).

const fs = require("node:fs");
const path = require("node:path");

// --- Tagged JSON, the same on the phone (app/src/main/assets/bridge.js).
function encode(value) {
  if (value === undefined) return { __t: "u" };
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : { __t: "n", v: String(value) };
  if (typeof value === "bigint") return { __t: "bi", v: value.toString() };
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return { __t: "b", v: Buffer.from(value).toString("base64") };
  if (value instanceof ArrayBuffer) return { __t: "ab", v: Buffer.from(value).toString("base64") };
  if (value instanceof Date) return { __t: "d", v: value.toISOString() };
  if (value instanceof Error) return { __t: "e", message: value.message, name: value.name, stack: value.stack };
  if (value instanceof Map) return { __t: "m", v: [...value].map(([k, v]) => [encode(k), encode(v)]) };
  if (value instanceof Set) return { __t: "s", v: [...value].map(encode) };
  if (Array.isArray(value)) return value.map(encode);
  if (typeof value === "function") return { __t: "u" };
  if (typeof value === "object") {
    let out = {};
    for (let [key, item] of Object.entries(value)) out[key] = encode(item);
    return out.__t !== undefined ? { __t: "o", v: out } : out;
  }
  return null;
}
function decode(value) {
  if (Array.isArray(value)) return value.map(decode);
  if (!value || typeof value !== "object") return value;
  switch (value.__t) {
    case "u": return undefined;
    case "n": return Number(value.v);
    case "bi": return BigInt(value.v);
    case "b": return new Uint8Array(Buffer.from(value.v, "base64"));
    case "ab": { let b = Buffer.from(value.v, "base64"); return b.buffer.slice(b.byteOffset, b.byteOffset + b.length); }
    case "d": return new Date(value.v);
    case "e": return Object.assign(new Error(value.message), { name: value.name });
    case "m": return new Map(value.v.map(([k, v]) => [decode(k), decode(v)]));
    case "s": return new Set(value.v.map(decode));
    case "o": { let out = {}; for (let [k, v] of Object.entries(value.v)) out[k] = decode(v); return out; }
  }
  let out = {};
  for (let [key, item] of Object.entries(value)) out[key] = decode(item);
  return out;
}

// --- The main view, its IPC handlers and the event tee.
const listeners = (globalThis.__relayListeners ??= new Set()); // (channel, args) => void, one per phone event stream; shared across hot reloads
let teed = null; // the webContents whose send is teed

function mainWebContents(ctx) {
  let view = ctx.mainView();
  let contents = view?.webContents;
  if (!contents || contents.isDestroyed()) throw Error("the desktop main view is not open");
  return contents;
}

function broadcast(channel, args) {
  for (let listener of listeners) {
    try {
      listener(channel, args);
    } catch {}
  }
}

/** Tees what the main process sends to the main view (webContents.send and its main frame's send) to the phones. */
function teeEvents(ctx) {
  let contents = mainWebContents(ctx);
  if (teed === contents) return;
  teed = contents;
  if (!contents.__relayTeedV2) {
    let original = contents.send.bind(contents);
    contents.send = (channel, ...args) => {
      original(channel, ...args);
      broadcast(channel, args);
    };
    contents.__relayTeedV2 = true;
  }
  let frameProto = Object.getPrototypeOf(contents.mainFrame);
  if (!frameProto.__relayTeedV2) {
    let originalFrameSend = frameProto.send;
    frameProto.send = function (channel, ...args) {
      let result = originalFrameSend.call(this, channel, ...args);
      let main = teed && !teed.isDestroyed() ? teed.mainFrame : null;
      if (main && this.processId === main.processId && this.routingId === main.routingId) broadcast(channel, args);
      return result;
    };
    frameProto.__relayTeedV2 = true;
  }
}

function fakeEvent(ctx, contents, extra = {}) {
  let frame = contents.mainFrame;
  return {
    sender: contents,
    senderFrame: frame,
    frameId: frame.routingId,
    processId: frame.processId,
    type: "frame",
    ports: [],
    returnValue: undefined,
    reply: (channel, ...args) => contents.send(channel, ...args),
    preventDefault() {},
    defaultPrevented: false,
    ...extra,
  };
}

async function invoke(ctx, channel, args) {
  let contents = mainWebContents(ctx);
  let handler = contents.ipc?._invokeHandlers?.get(channel) ?? ctx.electron.ipcMain._invokeHandlers?.get(channel);
  if (!handler) throw Error(`No handler registered for '${channel}'`);
  return await handler(fakeEvent(ctx, contents), ...args);
}

function emitOn(ctx, channel, event, args) {
  let contents = mainWebContents(ctx);
  let handled = contents.ipc.emit(channel, event, ...args);
  handled = ctx.electron.ipcMain.emit(channel, event, ...args) || handled;
  return handled;
}

async function body(ctx, request) {
  let text = (await ctx.readBody(request)).toString("utf8");
  let parsed = text ? JSON.parse(text) : {};
  return { channel: String(parsed.channel ?? ""), args: decode(parsed.args ?? []) };
}

function preloadFile(ctx) {
  return path.join(ctx.electron.app.getAppPath(), ".vite", "build", "mainView.js");
}

async function pageCookies(ctx) {
  let base = ctx.claudeAiUrl();
  let cookies = await ctx.electron.session.defaultSession.cookies.get({ url: base });
  return cookies.filter((cookie) => !cookie.httpOnly).map((cookie) => ({ name: cookie.name, value: cookie.value, path: cookie.path, domain: cookie.domain, secure: cookie.secure, expirationDate: cookie.expirationDate }));
}

// --- The phone WebView's claude.ai requests, as-is, with the desktop session.
const DROPPED_REQUEST = new Set(["host", "authorization", "connection", "content-length", "accept-encoding", "cookie", "user-agent", "transfer-encoding", "keep-alive", "upgrade", "x-relay-proxy", "x-relay-redirect", "x-relay-body"]);
const DROPPED_RESPONSE = new Set(["content-encoding", "content-length", "transfer-encoding", "connection", "set-cookie", "keep-alive", "alt-svc", "strict-transport-security"]);

/** Proxies to claude.ai. x-relay-redirect: manual returns 3xx as-is (navigations); otherwise redirects are followed. */
async function proxyPage(ctx, request, response, url) {
  let base = ctx.claudeAiUrl().replace(/\/$/, "");
  let target = `${base}${url.pathname}${url.search}`;
  let headers = {};
  for (let [name, value] of Object.entries(request.headers)) {
    if (!DROPPED_REQUEST.has(name)) headers[name] = Array.isArray(value) ? value.join(", ") : value;
  }
  if (!headers.origin && request.method !== "GET" && request.method !== "HEAD") headers.origin = base;
  let method = request.method ?? "GET";
  let requestBody = method === "GET" || method === "HEAD" ? undefined : await ctx.readBody(request);
  let abort = new AbortController();
  response.on("close", () => abort.abort());
  let upstream;
  try {
    upstream = await ctx.electron.net.fetch(target, { method, headers, body: requestBody, signal: abort.signal, redirect: request.headers["x-relay-redirect"] === "manual" ? "manual" : "follow", bypassCustomProtocolHandlers: true });
  } catch (caught) {
    ctx.json(response, 502, { error: `upstream: ${caught.message}` });
    return;
  }
  let out = { "Cache-Control": upstream.headers.get("cache-control") ?? "no-store" };
  upstream.headers.forEach((value, name) => {
    if (!DROPPED_RESPONSE.has(name.toLowerCase())) out[name] = value;
  });
  // Cookies page scripts can read are handed to the phone, which keeps them in its WebView's jar.
  let setCookies = (upstream.headers.getSetCookie?.() ?? []).filter((cookie) => !/;\s*httponly/i.test(cookie));
  if (setCookies.length) out["x-relay-set-cookie"] = JSON.stringify(setCookies);
  if (upstream.redirected) out["x-relay-final-url"] = upstream.url;
  response.writeHead(upstream.status, out);
  if (!upstream.body) {
    response.end();
    return;
  }
  let reader = upstream.body.getReader();
  try {
    for (;;) {
      let { done, value } = await reader.read();
      if (done) break;
      response.write(Buffer.from(value));
    }
  } catch (caught) {
    if (!abort.signal.aborted) ctx.warn(`relay: page stream ${url.pathname} broke: ${caught.message}`);
  }
  response.end();
}


// --- The native phone app's API (/m/...): small JSON shaped for the screens, built here so the phone stays lean.
const PROJECT_COLORS = ["#e5534b", "#f0883e", "#e8c547", "#a3d43f", "#3fa85a", "#2bb5a5", "#4fc3f7", "#3f6fe0", "#8a6cf0", "#c060d8", "#f06aa8", "#f4a3b0", "#a8693c", "#d8bf8a", "#8f8a80", "#6f8fb0", "#8c2f39", "#ff7f6e", "#c98a12", "#7d8b2a", "#1f7a4a", "#8fe3c0", "#2b4c9b", "#e04fd0"];
const gitCache = new Map(); // cwd -> { at, branch, repo }

function channelFor(ctx, iface, method) {
  let contents = mainWebContents(ctx);
  for (let key of contents.ipc._invokeHandlers.keys()) if (key.endsWith(`_$_${iface}_$_${method}`)) return key;
  throw Error(`no ${iface}.${method}`);
}
const call = (ctx, iface, method, ...args) => invoke(ctx, channelFor(ctx, iface, method), args);
const pt = (ctx, name, ...args) => invoke(ctx, `powertoys:${name}`, args);

/**
 * The folder's branch and origin repository, read from its .git files. Never by running git: the phone asks for
 * every session's folder at once, and each process launch holds the main process ~100 ms, so two per folder froze
 * the desktop app for 3-6 s about once a minute (measured 2026-12-21).
 */
function gitInfo(ctx, cwd) {
  let hit = gitCache.get(cwd);
  if (hit && Date.now() - hit.at < 60000) return hit.promise;
  // One folder that cannot be read must not cost the phone its whole list.
  let promise = readGitInfo(cwd).catch((caught) => {
    ctx.warn(`relay: reading the git data of ${cwd} failed: ${caught.message}`);
    return { branch: "", repo: "" };
  });
  gitCache.set(cwd, { at: Date.now(), promise });
  return promise;
}
/** A file's text, or null when there is no such file. */
const gitFileText = (file) =>
  fs.promises.readFile(file, "utf8").catch((caught) => {
    if (["ENOENT", "ENOTDIR", "EISDIR"].includes(caught.code)) return null;
    throw caught;
  });
async function readGitInfo(cwd) {
  let none = { branch: "", repo: "" };
  if (!cwd) return none;
  for (let folder = path.resolve(cwd); ; folder = path.dirname(folder)) {
    let gitDir = path.join(folder, ".git");
    // In a worktree or submodule .git is a file: "gitdir: <folder>".
    let link = /^gitdir: (.+)$/m.exec((await gitFileText(gitDir)) ?? "");
    if (link) gitDir = path.resolve(folder, link[1].trim());
    let head = await gitFileText(path.join(gitDir, "HEAD"));
    if (head !== null) {
      // A worktree shares the main repository's config; "commondir" says where that is.
      let common = await gitFileText(path.join(gitDir, "commondir"));
      let config = (await gitFileText(path.join(common ? path.resolve(gitDir, common.trim()) : gitDir, "config"))) ?? "";
      let branch = /^ref: refs\/heads\/(.+)$/m.exec(head)?.[1].trim() ?? "HEAD";
      let url = /^\s*url\s*=\s*(.+?)\s*$/m.exec(/^\[remote "origin"\]([^[]*)/m.exec(config)?.[1] ?? "")?.[1] ?? "";
      let match = /[:/]([^/:]+\/[^/]+?)(?:\.git)?$/.exec(url);
      return { branch, repo: match ? match[1].toLowerCase() : "" };
    }
    if (path.dirname(folder) === folder) return none;
  }
}

function settingFor(map, key) {
  if (!map) return undefined;
  if (key in map) return map[key];
  let norm = (value) => value.replace(/\//g, "\\").replace(/\\+$/, "");
  let found = Object.keys(map).find((other) => norm(other) === norm(key));
  return found === undefined ? undefined : map[found];
}
function projectColor(settings, key) {
  for (let map of [settings?.projectColors, settings?.autoProjectColors]) {
    let color = settingFor(map, key);
    if (typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color)) return color;
  }
  let hash = 0;
  for (let character of key) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
  return PROJECT_COLORS[hash % PROJECT_COLORS.length];
}

function modelLabel(model) {
  let match = /claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d+))?/.exec(model ?? "");
  if (!match) return model ?? "";
  return `${match[1][0].toUpperCase()}${match[1].slice(1)} ${match[2]}${match[3] && match[3].length < 3 ? "." + match[3] : ""}`;
}

// --- Power tools for the phone: changes and PR, tasks, new sessions, usage, search, desktop screenshot.
const cwdOf = (ctx, sessionId) => {
  let cwd = ctx.sessionManager?.()?.sessions?.get(sessionId)?.cwd;
  if (!cwd) throw Error("no folder for this session");
  return cwd;
};
/** The session's branch against the default branch, uncommitted work included, with each file's patch. */
async function changesOf(ctx, sessionId, onlyPath, withPatches = !!onlyPath) {
  let cwd = cwdOf(ctx, sessionId);
  let info = await call(ctx, "LocalSessions", "getGitInfo", cwd);
  if (!info) return { files: [] };
  let diff = await call(ctx, "LocalSessions", "getGitDiff", cwd, info.defaultBranch || "main");
  return {
    branch: info.branch ?? "",
    base: diff?.base_ref ?? "",
    repo: info.repo ?? "",
    ahead: diff?.ahead_by ?? 0,
    behind: diff?.behind_by ?? 0,
    files: (diff?.files ?? []).filter((file) => !onlyPath || file.filename === onlyPath).map((file) => ({ path: file.filename, status: file.status, add: file.additions ?? 0, del: file.deletions ?? 0, ...(withPatches ? { patch: clip(file.patch ?? "", 80000) } : {}) })),
  };
}
/** Each PR of the session with its checks, merge state and draft flag. */
async function prsOf(ctx, sessionId) {
  let cwd = cwdOf(ctx, sessionId);
  let view = (await call(ctx, "LocalSessions", "getAll")).find((session) => session.sessionId === sessionId);
  return Promise.all((view?.prs ?? []).map(async (pr) => {
    let number = pr.number ?? pr.prNumber;
    let repo = /github\.com\/([^/]+\/[^/]+)\/pull/.exec(pr.url ?? pr.htmlUrl ?? "")?.[1];
    let checks = await call(ctx, "LocalSessions", "getPrChecks", cwd, number, repo).catch(() => null);
    return {
      number, repo: repo ?? "", url: pr.url ?? pr.htmlUrl ?? "", state: checks?.prState ?? pr.state ?? "", draft: checks?.isDraft === true,
      mergeable: checks?.mergeStateStatus ?? "", autoFix: pr.autoFix === true,
      checks: (checks?.checks ?? []).map((check) => ({ name: check.name, state: check.state, bucket: check.bucket ?? "", url: check.url ?? "" })),
    };
  }));
}
/** A new Code session through the app's command requests (scripts/powertoys-command.mjs), which start it like the app does. */
async function newSession(p) {
  let dir = path.join(process.env.APPDATA ?? "", "Claude", "powertoys");
  let id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  let venice = p.venice === true;
  fs.writeFileSync(path.join(dir, "command-request.json"), JSON.stringify({ id, command: "newSession", folder: String(p.folder ?? ""), text: String(p.text ?? ""), ...(p.mode ? { permissionMode: String(p.mode) } : {}), ...(venice && { venice: true }), ...(p.worktree === true && { worktree: true }), ...(!venice && p.model && { model: String(p.model) }), ...(!venice && p.effort && { effort: String(p.effort) }) }));
  // A Venice session may first wait for the proxy to start (Venice's model list, then LiteLLM).
  let limit = venice ? 60000 : 25000;
  for (let waited = 0; waited < limit; waited += 250) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    let result = null;
    try {
      result = JSON.parse(fs.readFileSync(path.join(dir, "command-result.json"), "utf8"));
    } catch {}
    if (result?.id === id) {
      if (!result.ok) throw Error(result.error);
      return result.result?.sessionId ?? null;
    }
  }
  throw Error(`the desktop did not answer within ${limit / 1000} s`);
}
/** The desktop's Venice sessions (powertoys\\venice-sessions.json): Code sessions whose model requests go to Venice AI. */
function readVeniceIds() {
  try {
    return JSON.parse(fs.readFileSync(path.join(process.env.APPDATA ?? "", "Claude", "powertoys", "venice-sessions.json"), "utf8"));
  } catch {
    return [];
  }
}
/** Folders to start a session in: every session's folder, most recent first, then the editors' recent projects. */
async function foldersOf(ctx) {
  let seen = new Set();
  let out = [];
  let add = (folder, name) => {
    if (!folder || seen.has(folder.toLowerCase())) return;
    seen.add(folder.toLowerCase());
    out.push({ path: folder, name: name || folder.split(/[\\/]/).filter(Boolean).pop() || folder });
  };
  let all = (await call(ctx, "LocalSessions", "getAll")).sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
  for (let session of all) add(session.cwd);
  for (let project of (await call(ctx, "LocalSessions", "getDetectedProjects").catch(() => [])) ?? []) add(project.path, project.name);
  return out.slice(0, 60);
}
/** The whole desktop as a JPEG, for a glance from the phone. */
async function desktopShot(ctx) {
  let { desktopCapturer, screen } = ctx.electron;
  let size = screen.getPrimaryDisplay().size;
  let scale = Math.min(1, 1920 / size.width);
  let sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: Math.round(size.width * scale), height: Math.round(size.height * scale) } });
  let image = sources[0]?.thumbnail;
  if (!image || image.isEmpty()) throw Error("no screen to capture");
  return { meta: { type: "image/jpeg" }, bytes: image.toJPEG(80) };
}

/** Messages waiting for the turn to end, as the desktop's queue bar lists them; "Send now" promotes one. */
function queueOf(ctx, sessionId) {
  let sends = ctx.sessionManager?.()?.sessions?.get(sessionId)?.deferredSends ?? [];
  return sends.map(({ msg }) => {
    let content = msg?.message?.content;
    return { id: msg?.uuid ?? "", text: typeof content === "string" ? content : textOf(content), imgs: Array.isArray(content) ? content.filter((block) => block?.type === "image").length : 0 };
  }).filter((entry) => entry.id);
}

// What the fleet view shows of a session, from the manager's record (checked live 2026-12-21): postTurnSummary holds
// status_category (completed / blocked / review_ready / ...), status_detail and needs_action; a side session's parent is
// displayParentSessionId, dispatchParentId or attachedParentIdOf; pending requests live on permissionBroker.
function fleetOf(ctx, sessionId) {
  let manager = ctx.sessionManager?.();
  let record = manager?.sessions?.get(sessionId);
  if (!record) return {};
  let summary = record.postTurnSummary ?? {};
  let error = record.error ? String(record.error.message ?? record.error) : "";
  return {
    status: String(summary.status_category ?? ""),
    detail: String(summary.status_detail ?? ""),
    needs: String(summary.needs_action ?? ""),
    suggestion: String(record.promptSuggestion ?? ""), // the next message Claude Code suggests, grey in the desktop's empty box
    parent: record.displayParentSessionId ?? record.dispatchParentId ?? manager.attachedParentIdOf?.(sessionId) ?? "",
    forkedFrom: record.forkedFromSessionId ?? "",
    error: clip(error, 200),
    pending: (manager.permissionBroker?.getPendingRequestsForSession(sessionId) ?? []).length,
  };
}

async function sessionList(ctx) {
  let all = await call(ctx, "LocalSessions", "getAll");
  let state = await pt(ctx, "getState").catch(() => null);
  let live = all.filter((session) => !session.isArchived).sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0)).slice(0, 80);
  let extras = await pt(ctx, "tabExtras", live.map((session) => session.sessionId)).catch(() => ({}));
  let veniceIds = new Set(readVeniceIds());
  return Promise.all(
    live.map(async (session) => {
      let git = session.folderExists === false ? { branch: "", repo: "" } : await gitInfo(ctx, session.cwd);
      let key = git.repo || String(session.cwd ?? "").toLowerCase();
      let extra = extras?.[session.sessionId] ?? {};
      let todos = extra.todos?.items ?? [];
      return {
        id: session.sessionId,
        title: session.title || "New session",
        cwd: session.cwd,
        folder: String(session.cwd ?? "").split(/[\\/]/).filter(Boolean).pop() ?? "",
        branch: git.branch,
        project: git.repo || String(session.cwd ?? "").split(/[\\/]/).filter(Boolean).pop() || "",
        color: state?.settings?.colorProjects === false ? null : projectColor(state?.settings, key),
        running: session.turnRunning === true,
        at: session.lastActivityAt ?? session.createdAt ?? 0,
        model: session.model ?? "",
        modelLabel: modelLabel(session.model),
        effort: session.effort ?? "",
        mode: session.permissionMode ?? "",
        starred: session.isStarred === true,
        summary: session.taskSummary ?? "",
        queued: (session.sendsQueued ?? []).length,
        queue: queueOf(ctx, session.sessionId),
        tasks: (session.backgroundTasks ?? []).map((task) => ({ id: task.taskId, type: task.taskType, text: task.description ?? "", started: task.startedAt ?? 0 })),
        awake: session.manualKeepAwake === true,
        venice: veniceIds.has(session.sessionId),
        prs: (session.prs ?? []).map((pr) => ({ number: pr.number ?? pr.prNumber, url: pr.url ?? pr.htmlUrl, state: pr.state ?? "" })),
        todos: todos.map((todo) => ({ text: todo.content, status: todo.status, est: todo.estimate ?? 0, started: todo.startedAt ?? 0, done: todo.doneAt ?? 0 })),
        reason: extra.reason ?? "",
        // The fleet view: the desktop's own after-turn summary, its parent (side sessions), its pending requests.
        ...fleetOf(ctx, session.sessionId),
      };
    }),
  );
}

const clip = (text, max) => (text.length > max ? text.slice(0, max) + "…" : text);
function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((block) => block && block.type === "text").map((block) => block.text).join("\n");
}
function toolSummary(input) {
  input = input ?? {};
  let pick = input.description ?? input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.query ?? input.prompt ?? input.subject ?? input.content;
  return typeof pick === "string" ? pick : JSON.stringify(input);
}
function userText(message) {
  let text = textOf(message.message?.content).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
  if (!text || /^<(command-|local-command|task-notification|bash-|user-memory|ide_)/.test(text)) return "";
  if (message.isMeta || message.isCompactSummary || message.isSynthetic) return "";
  return text;
}
// Pictures in messages and tool results, kept by reference: items carry the reference, the phone fetches the bytes once.
const images = new Map(); // ref -> { type, data }
function imageRefs(content, key) {
  if (!Array.isArray(content)) return [];
  let refs = [];
  content.forEach((block, index) => {
    if (block?.type !== "image" || block.source?.type !== "base64" || typeof block.source.data !== "string") return;
    let ref = `${key}:${index}`;
    images.delete(ref);
    images.set(ref, { type: block.source.media_type ?? "image/png", data: block.source.data });
    refs.push(ref);
  });
  while (images.size > 300) images.delete(images.keys().next().value);
  return refs;
}

/** A turn's wrap-up as the desktop's next-step box: the recap, the one question, and its buttons. */
function nextStep(block) {
  let input = block.input ?? {};
  let actions = Array.isArray(input.actions) ? input.actions : [];
  return {
    k: "next",
    id: block.id,
    text: String(input.recap ?? input.outcome ?? ""),
    name: String(input.ask ?? ""),
    acts: actions.map((a) => ({ label: String(a?.label ?? ""), action: String(a?.action ?? "") })).filter((a) => a.label || a.action),
    blocked: input.blocked === true,
  };
}

/** The transcript's SDK messages as the phone's items: user, text, think, tool, next, result, end. */
function toItems(messages) {
  let out = [];
  let snapshots = new Map(); // tool_use_id of a `cad ... snapshot` command -> true
  for (let message of messages) {
    if (!message || message.isSidechain || message.parent_tool_use_id) continue;
    if (message.type === "user") {
      let content = message.message?.content;
      if (Array.isArray(content) && content.some((block) => block?.type === "tool_result")) {
        for (let block of content) {
          if (block?.type === "tool_result") out.push({ k: "result", id: block.tool_use_id, err: block.is_error === true, text: clip(textOf(block.content) || (typeof block.content === "string" ? block.content : ""), 1500), imgs: imageRefs(block.content, block.tool_use_id) });
          // A CAD Viewer snapshot (`cad <type> snapshot`): the PNGs it wrote become a picture card, as files sent to you.
          if (block?.type === "tool_result" && snapshots.has(block.tool_use_id) && block.is_error !== true) {
            let text = textOf(block.content) || (typeof block.content === "string" ? block.content : "");
            let pngs = [...new Set([...text.matchAll(/(?:[A-Za-z]:[\\/]|\/)[^\s"'<>|*?]+?\.png\b/g)].map((m) => m[0]))].slice(0, 8);
            if (pngs.length) out.push({ k: "files", id: `${block.tool_use_id}:snapshot`, text: "CAD snapshot", files: pngs });
          }
        }
        continue;
      }
      let text = userText(message);
      let imgs = message.isMeta || message.isCompactSummary || message.isSynthetic ? [] : imageRefs(content, message.uuid);
      if (text || imgs.length) out.push({ k: "user", id: message.uuid, text, at: message.timestamp, imgs });
    } else if (message.type === "assistant") {
      (message.message?.content ?? []).forEach((block, index) => {
        if (block?.type === "text" && block.text.trim()) out.push({ k: "text", id: `${message.uuid}:${index}`, mid: message.message?.id, text: block.text, at: message.timestamp });
        else if (block?.type === "thinking" && block.thinking) out.push({ k: "think", id: `${message.uuid}:${index}`, text: clip(block.thinking, 4000) });
        else if (block?.type === "tool_use" && /__wrap_up$/.test(block.name ?? "")) out.push(nextStep(block));
        else if (block?.type === "tool_use" && /__mark_chapter$/.test(block.name ?? "")) out.push({ k: "chapter", id: block.id, text: String(block.input?.title ?? ""), name: String(block.input?.summary ?? "") });
        // Files sent to the user (the desktop draws them as cards): the phone draws them as cards that open its viewer.
        else if (block?.type === "tool_use" && /(^|__)SendUserFile$/.test(block.name ?? "")) out.push({ k: "files", id: block.id, text: String(block.input?.caption ?? ""), files: (Array.isArray(block.input?.files) ? block.input.files : []).map(String) });
        else if (block?.type === "tool_use") {
          if (/^(Bash|PowerShell)$/.test(block.name ?? "") && /\bcad(?:\.exe)?\s+\S+\s+snapshot\b/.test(String(block.input?.command ?? ""))) snapshots.set(block.id, true);
          out.push({ k: "tool", id: block.id, name: block.name, sum: clip(toolSummary(block.input), 300) });
        }
      });
    } else if (message.type === "result") {
      out.push({ k: "end", id: message.uuid, err: message.is_error === true, ms: message.duration_ms ?? 0 });
    }
  }
  return out;
}

// --- Updates for the phone app: the newest APK in the drop folder (release builds copy themselves there).
const UPDATE_DIR = path.join(process.env.APPDATA ?? "", "Claude", "powertoys", "mobile", "updates");
const apkHashes = new Map(); // file:mtime -> sha256
function newestApk() {
  let files = [];
  try {
    files = fs.readdirSync(UPDATE_DIR).filter((name) => name.toLowerCase().endsWith(".apk")).map((name) => {
      let file = path.join(UPDATE_DIR, name);
      return { name, file, stat: fs.statSync(file) };
    });
  } catch {
    return null;
  }
  files.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
  return files[0] ?? null;
}
function updateInfo() {
  let apk = newestApk();
  if (!apk) return null;
  let key = `${apk.file}:${apk.stat.mtimeMs}:${apk.stat.size}`;
  if (!apkHashes.has(key)) apkHashes.set(key, require("crypto").createHash("sha256").update(fs.readFileSync(apk.file)).digest("hex"));
  return { name: apk.name, size: apk.stat.size, at: Math.round(apk.stat.mtimeMs), sha256: apkHashes.get(key) };
}
/** Tells connected phones when an APK lands in the drop folder; one watcher across hot reloads. */
function watchUpdates() {
  globalThis.__powertoysApkWatch?.close();
  try {
    fs.mkdirSync(UPDATE_DIR, { recursive: true });
    let timer = null;
    globalThis.__powertoysApkWatch = fs.watch(UPDATE_DIR, () => {
      clearTimeout(timer);
      timer = setTimeout(() => broadcast("powertoys:mobileUpdate", []), 1500);
    });
  } catch (caught) {
    globalThis.__powertoysApkWatch = null;
  }
}
watchUpdates();

/** A tool permission request still waiting in any local session, as the session manager holds it (with its input). */
function pendingRequest(ctx, requestId) {
  let manager = ctx.sessionManager();
  for (let record of manager?.sessions?.values?.() ?? []) {
    for (let pending of manager.permissionBroker?.getPendingRequestsForSession(record.sessionId) ?? []) {
      if (pending.requestId === requestId) return pending;
    }
  }
  return null;
}

async function routeMobile(ctx, request, response, url) {
  let route = url.pathname;
  let parts = route.split("/").filter(Boolean); // ["m", ...]
  let readJson = async () => {
    let text = (await ctx.readBody(request)).toString("utf8");
    return text ? JSON.parse(text) : {};
  };
  // A file of the desktop's, streamed with byte ranges (the video player seeks with these):
  // ?id=<session>&path=<inside its folder>, or ?path=<absolute path>.
  if (route === "/m/file" && request.method === "GET") {
    let sessionId = url.searchParams.get("id");
    let wanted = url.searchParams.get("path") ?? "";
    let full = sessionId ? namedFile(ctx, sessionId, wanted) : path.resolve(wanted);
    let stat;
    try {
      stat = fs.statSync(full);
    } catch {
      ctx.json(response, 404, { error: "no such file" });
      return true;
    }
    let type = MEDIA_TYPES[path.extname(full).toLowerCase()] ?? "application/octet-stream";
    let range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range ?? "");
    if (range && stat.size > 0) {
      let start = range[1] ? Number(range[1]) : Math.max(0, stat.size - Number(range[2]));
      let end = range[1] && range[2] ? Math.min(Number(range[2]), stat.size - 1) : stat.size - 1;
      if (start >= stat.size || start > end) {
        response.writeHead(416, { "Content-Range": `bytes */${stat.size}` }).end();
        return true;
      }
      response.writeHead(206, { "Content-Type": type, "Accept-Ranges": "bytes", "Content-Range": `bytes ${start}-${end}/${stat.size}`, "Content-Length": end - start + 1 });
      fs.createReadStream(full, { start, end }).pipe(response);
    } else {
      response.writeHead(200, { "Content-Type": type, "Accept-Ranges": "bytes", "Content-Length": stat.size });
      fs.createReadStream(full).pipe(response);
    }
    return true;
  }
  // A dev server of this computer, for the phone's preview: /m/preview/<port>/<path>.
  if (parts[1] === "preview" && /^\d+$/.test(parts[2] ?? "")) {
    let port = Number(parts[2]);
    let rest = route.slice(`/m/preview/${port}`.length) || "/";
    let headers = { ...request.headers, host: `localhost:${port}` };
    for (let name of ["authorization", "x-relay-token", "accept-encoding"]) delete headers[name];
    await new Promise((resolve) => {
      let upstream = require("node:http").request({ host: "127.0.0.1", port, method: request.method, path: rest + url.search, headers }, (answer) => {
        response.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(response);
        answer.on("end", resolve);
      });
      upstream.on("error", (caught) => {
        if (!response.headersSent) response.writeHead(502, { "Content-Type": "text/plain" });
        response.end(`Nothing answers on port ${port}: ${caught.message}`);
        resolve();
      });
      request.pipe(upstream);
    });
    return true;
  }
  if (route === "/m/apk" && request.method === "GET") {
    let apk = newestApk();
    if (!apk) {
      ctx.json(response, 404, { error: "no APK in the drop folder" });
      return true;
    }
    response.writeHead(200, { "Content-Type": "application/vnd.android.package-archive", "Content-Length": apk.stat.size });
    fs.createReadStream(apk.file).pipe(response);
    return true;
  }
  if (route === "/m/sessions" && request.method === "GET") {
    ctx.json(response, 200, { sessions: await sessionList(ctx) });
    return true;
  }
  if (parts[1] === "sessions" && parts[2]) {
    let id = decodeURIComponent(parts[2]);
    let action = parts[3] ?? "";
    if (action === "transcript" && request.method === "GET") {
      let limit = Math.min(Number(url.searchParams.get("limit")) || 400, 2000);
      let before = url.searchParams.get("before");
      let page = before ? await call(ctx, "LocalSessions", "getTranscriptPage", id, before, limit) : await call(ctx, "LocalSessions", "getTranscriptTail", id, limit);
      let messages = page?.messages ?? [];
      ctx.json(response, 200, { items: toItems(messages), hasMore: page?.hasMore === true, first: messages[0]?.uuid ?? null });
      return true;
    }
    if (request.method === "POST") {
      let input = await readJson();
      let result = null;
      if (action === "send") result = await call(ctx, "LocalSessions", "sendMessage", id, String(input.text ?? ""));
      else if (action === "interrupt") result = await call(ctx, "LocalSessions", "interrupt", id);
      else if (action === "rename") result = input.auto ? await pt(ctx, "autoRename", id) : await pt(ctx, "renameTo", id, String(input.title ?? ""));
      else if (action === "archive") result = await call(ctx, "LocalSessions", "archive", id);
      else if (action === "mode") result = await call(ctx, "LocalSessions", "setPermissionMode", id, String(input.mode));
      else if (action === "model") result = await call(ctx, "LocalSessions", "setModel", id, String(input.model));
      else if (action === "effort") result = await call(ctx, "LocalSessions", "setEffort", id, String(input.effort));
      else if (action === "mute") result = await pt(ctx, "muteSession", id, input.muted === true);
      else {
        ctx.json(response, 404, { error: `unknown action ${action}` });
        return true;
      }
      ctx.json(response, 200, { ok: true, result: result ?? null });
      return true;
    }
  }
  // An agent's question (AskUserQuestion) that is still waiting: GET gives its questions; POST { answers: [one per
  // question: a label or typed text, or for a multi-select question a list of them] } answers it as the in-app card
  // does (answers keyed by question text; "[No preference]" skips one).
  if (parts[1] === "question" && parts[2]) {
    let requestId = decodeURIComponent(parts[2]);
    let pending = pendingRequest(ctx, requestId);
    if (!pending || pending.toolName !== "AskUserQuestion") {
      ctx.json(response, 404, { error: "that question is no longer waiting" });
      return true;
    }
    let questions = Array.isArray(pending.input?.questions) ? pending.input.questions : [];
    if (request.method === "GET") {
      ctx.json(response, 200, { requestId, sessionId: pending.sessionId, questions });
      return true;
    }
    if (request.method === "POST") {
      let answers = (await readJson()).answers;
      let text = (value) => typeof value === "string" && value.trim() !== "";
      let valid = (answer, question) =>
        text(answer) || (question.multiSelect === true && Array.isArray(answer) && answer.length > 0 && answer.every(text));
      if (!Array.isArray(answers) || answers.length !== questions.length || answers.some((answer, index) => !valid(answer, questions[index]))) {
        ctx.json(response, 400, { error: `one answer per question (${questions.length})` });
        return true;
      }
      let updatedInput = { questions, answers: Object.fromEntries(questions.map((question, index) => [question.question, question.multiSelect === true && !Array.isArray(answers[index]) ? [answers[index]] : answers[index]])) };
      ctx.log(`relay: question ${requestId}: answering from the phone`);
      await call(ctx, "LocalSessions", "respondToToolPermission", requestId, "once", updatedInput);
      ctx.log(`relay: question ${requestId} answered from the phone`);
      ctx.json(response, 200, { ok: true });
      return true;
    }
  }
  if (route === "/m/link" && request.method === "GET") {
    // Slack / GitHub / Jira link expansion, as the desktop's tabs show it.
    ctx.json(response, 200, { preview: await pt(ctx, "linkPreview", url.searchParams.get("url") ?? "") });
    return true;
  }
  if (route === "/m/events" && request.method === "GET") {
    teeEvents(ctx);
    response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    response.write(`: connected\n\n`);
    let send = (value) => response.write(`data: ${JSON.stringify(value)}\n\n`);
    let listener = (channel, args) => {
      if (!channel.endsWith("_$_LocalSessions_$_onEvent")) return;
      let event = args[0];
      if (!event || typeof event.sessionId !== "string") return;
      let sid = event.sessionId;
      if (event.type === "message" && event.message) {
        let message = event.message;
        if (message.type === "stream_event") {
          if (message.parent_tool_use_id) return;
          let inner = message.event ?? {};
          if (inner.type === "content_block_delta" && inner.delta?.type === "text_delta") send({ t: "delta", sid, text: inner.delta.text });
          else if (inner.type === "message_start") send({ t: "start", sid });
          return;
        }
        for (let item of toItems([message])) send({ t: "item", sid, item });
        if (message.type === "result") send({ t: "session", sid });
        return;
      }
      send({ t: "session", sid, type: event.type });
    };
    listeners.add(listener);
    let ping = setInterval(() => response.write(`: ping\n\n`), 20000);
    response.on("close", () => {
      clearInterval(ping);
      listeners.delete(listener);
    });
    return true;
  }
  return false;
}

// --- Web chats (claude.ai) for the phone, through the desktop's signed-in session.
async function web(ctx, method, path, body) {
  let base = ctx.claudeAiUrl().replace(/\/$/, "");
  let response = await ctx.electron.net.fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", origin: base, referer: `${base}/`, "anthropic-client-platform": "web_claude_ai" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) throw Error(`claude.ai ${method} ${path.split("?")[0]}: ${await refusal(response)}`);
  let text = await response.text();
  return text ? JSON.parse(text) : null;
}
/** Why claude.ai refused a request: its own words (the API's error.message, or a Connect error's), after the status. */
async function refusal(response) {
  let body = null;
  try {
    body = JSON.parse(await response.text());
  } catch {}
  let reason = body?.error?.message ?? body?.details?.find((detail) => detail.debug?.message)?.debug.message ?? body?.message;
  return `HTTP ${response.status}${reason ? `, ${reason}` : ""}`;
}
async function orgId(ctx) {
  let account = await ctx.account();
  if (account?.orgId) return account.orgId;
  let orgs = await web(ctx, "GET", "/api/organizations");
  return orgs[0].uuid;
}
function chatText(message) {
  return (message.content ?? [])
    .map((block) => (block.type === "text" ? block.text : block.type === "tool_use" ? `\n\`${block.name}\`\n` : ""))
    .join("")
    .trim() || message.text || "";
}
async function chatList(ctx) {
  let org = await orgId(ctx);
  let list = await web(ctx, "GET", `/api/organizations/${org}/chat_conversations?limit=60&consistency=eventual`);
  return list.map((chat) => ({ id: chat.uuid, title: chat.name || "Untitled", at: Date.parse(chat.updated_at) || 0, model: chat.model ?? "", starred: chat.is_starred === true, project: chat.project?.name ?? "" }));
}
async function chatOpen(ctx, id) {
  let org = await orgId(ctx);
  let chat = await web(ctx, "GET", `/api/organizations/${org}/chat_conversations/${id}?tree=True&rendering_mode=messages&render_all_tools=true`);
  let byId = new Map(chat.chat_messages.map((message) => [message.uuid, message]));
  let path = [];
  for (let at = byId.get(chat.current_leaf_message_uuid); at; at = byId.get(at.parent_message_uuid)) path.unshift(at);
  if (!path.length) path = chat.chat_messages;
  return { id, title: chat.name || "Untitled", model: chat.model ?? "", leaf: path.at(-1)?.uuid ?? null, messages: path.map((message) => ({ id: message.uuid, role: message.sender === "human" ? "user" : "assistant", text: chatText(message), at: Date.parse(message.created_at) || 0, files: [...(message.files ?? []), ...(message.attachments ?? [])].map((file) => file.file_name).filter(Boolean) })) };
}
// Chats are sent to through claude.ai's ConversationService, as its own page does. The older /completion call answers
// 409 "conversation_upgraded" for a chat that has moved to the new experience (seen 2026-12-23: 54 of the last 60);
// the service takes every chat, old or new, and names a new one itself. It speaks Connect, in JSON.
const CHAT_SERVICE = "/claudeai-rpc/anthropic.bard.api.v1alpha.ConversationService/";
async function chatFetch(ctx, org, path, init, headers = {}) {
  let base = ctx.claudeAiUrl().replace(/\/$/, "");
  return ctx.electron.net.fetch(`${base}${path}`, {
    ...init,
    method: "POST",
    headers: { origin: base, referer: `${base}/`, "anthropic-client-platform": "web_claude_ai", "x-organization-uuid": org, ...headers },
  });
}
/** Asks the service for one action (sendMessage, stopGeneration, ...) in a chat. */
function chatAction(ctx, org, id, action, header = {}) {
  let mutationId = { sessionId: require("crypto").randomUUID(), version: "1" };
  return chatFetch(ctx, org, `${CHAT_SERVICE}PerformAction`, { body: JSON.stringify({ header: { mutationId, conversationId: id, ...header }, ...action }) },
    { "content-type": "application/json", "connect-protocol-version": "1", "anthropic-chat-conversation-uuid": id });
}
/** Stops a chat's reply; claude.ai keeps what was written. The turn's own stream then ends, and chatSend says so (wend). */
async function chatStop(ctx, id) {
  let response = await chatAction(ctx, await orgId(ctx), id, { stopGeneration: { intent: 1 } });
  if (!response.ok) throw Error(`Not stopped: ${await refusal(response)}`);
}
/** The phone's files, one after another in the frame's bytes, uploaded to claude.ai: their ids there, in order. */
async function chatUpload(ctx, org, files, blob) {
  let at = 0;
  return Promise.all(files.map(async (file) => {
    let form = new FormData();
    form.append("file", new Blob([blob.subarray(at, (at += file.size))], { type: file.type }), file.name);
    let response = await chatFetch(ctx, org, `/api/${org}/upload`, { body: form });
    if (!response.ok) throw Error(`${file.name} was not attached: ${await refusal(response)}`);
    return { id: (await response.json()).file_uuid, fileName: file.name };
  }));
}
/** The events of one StreamTimeline connection, until the server closes it. Each frame: a flag byte, a 4-byte length, JSON. */
async function* chatTimeline(ctx, org, id) {
  let body = Buffer.from(JSON.stringify({ conversationId: id }));
  let head = Buffer.alloc(5);
  head.writeUInt32BE(body.length, 1);
  let response = await chatFetch(ctx, org, `${CHAT_SERVICE}StreamTimeline`, { body: Buffer.concat([head, body]) },
    { "content-type": "application/connect+json", "connect-protocol-version": "1", "anthropic-chat-conversation-uuid": id });
  if (!response.ok || !response.body) throw Error(`the reply could not be read: ${await refusal(response)}`);
  let pending = Buffer.alloc(0);
  for await (let chunk of response.body) {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 5 && pending.length >= 5 + pending.readUInt32BE(1)) {
      let end = 5 + pending.readUInt32BE(1);
      let frame = JSON.parse(pending.subarray(5, end).toString("utf8"));
      pending = pending.subarray(end);
      if (frame.error) throw Error(frame.error.message ?? frame.error.code ?? "the reply's stream failed");
      if (frame.event) yield frame.event;
    }
  }
}
/**
 * Sends a web chat message (a new chat when id is empty), with files, and streams the reply as events: wstart once
 * claude.ai has the message in the chat, wdelta, then wend, or werror with the reason. A message that was not taken
 * fails the call instead, with nothing emitted.
 */
async function chatSend(ctx, input, emit) {
  let crypto = require("crypto");
  let org = await orgId(ctx);
  let created = !input.id;
  let id = input.id || crypto.randomUUID();
  let files = input.files ?? [];
  let attachments = await chatUpload(ctx, org, files, input.blob);
  let messageId = crypto.randomUUID();
  let assistantMessageId = crypto.randomUUID();
  let text = String(input.text ?? "");
  let timezone = input.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  let parentMessageId = created ? null : input.parent || (await chatOpen(ctx, id)).leaf;
  let response = await chatAction(ctx, org, id, {
    sendMessage: { messageId, assistantMessageId, text, timezone, locale: "en-US", ...(parentMessageId && { parentMessageId }), ...(attachments.length && { attachments }) },
  }, { timezone });
  if (!response.ok) throw Error(`Not sent: ${await refusal(response)}`);
  let at = Number((await response.json()).serverReceivedAtMs) || 0;

  let started = false;
  let start = () => {
    if (started) return;
    started = true;
    emit({ t: "wstart", cid: id, created, message: { id: messageId, role: "user", text, at, files: files.map((file) => file.name) } });
  };
  let groups = new Map(); // display group -> its message
  let blocks = new Map(); // text block of the reply -> its text, in the order they came
  let shown = "";
  let show = () => {
    let whole = [...blocks.values()].filter(Boolean).join("\n\n");
    // Only what is new goes out: a reopened stream starts again from the whole text.
    if (!whole.startsWith(shown) || whole === shown) return;
    emit({ t: "wdelta", cid: id, text: whole.slice(shown.length) });
    shown = whole;
  };
  try {
    let follow = async () => {
      // The server closes the stream now and then ("cadence"); a new one starts with the chat's whole state.
      for (let idle = 0; idle < 5; idle++) {
        if (idle) await new Promise((resolve) => setTimeout(resolve, 500));
        for await (let event of chatTimeline(ctx, org, id)) {
          if (event.append && blocks.has(event.append.contentBlockId)) {
            blocks.set(event.append.contentBlockId, blocks.get(event.append.contentBlockId) + (event.append.textDelta ?? ""));
            idle = 0;
            show();
          }
          if (event.error) throw Error(event.error.displayMessage || event.error.message || "Claude could not answer");
          let { conversation, displayGroups = [], contentBlocks = [] } = event.update ?? {};
          for (let group of displayGroups) groups.set(group.id, group.messageId);
          let leaf = conversation?.currentLeafMessageId;
          if (leaf === messageId || leaf === assistantMessageId) start();
          for (let block of contentBlocks) {
            if (block.textFormat && groups.get(block.displayGroupId) === assistantMessageId) blocks.set(block.id, block.text ?? "");
          }
          if (contentBlocks.length) show();
          if (!started || !conversation?.status) continue;
          if (conversation.status === "STATUS_RUNNING") idle = 0;
          else if (leaf === assistantMessageId && conversation.status === "STATUS_IDLE") return;
          else throw Error(conversation.statusTitle || conversation.statusDetail || "Claude did not answer");
        }
      }
      throw Error(started ? "The reply stopped arriving" : "claude.ai did not add the message to the chat");
    };
    await follow();
    // The phone reads the chat again on wend: only once claude.ai serves the finished reply.
    for (let tries = 0; tries < 20 && (await chatOpen(ctx, id)).leaf !== assistantMessageId; tries++) await new Promise((resolve) => setTimeout(resolve, 300));
    emit({ t: "wend", cid: id });
  } catch (caught) {
    if (!started) throw caught;
    ctx.warn(`relay: chat ${id}: ${caught.message}`);
    emit({ t: "werror", cid: id, error: caught.message });
  }
  return { id };
}

// --- The session's project files: @ mentions, the file browser, attachments.
const fileLists = new Map(); // cwd -> { at, promise }
/** Every file of the folder: git's list (tracked and untracked, not ignored) or, outside a repository, a walk. */
function projectFiles(cwd) {
  let hit = fileLists.get(cwd);
  if (hit && Date.now() - hit.at < 30000) return hit.promise;
  let promise = new Promise((resolve) =>
    require("child_process").execFile("git", ["-C", cwd, "ls-files", "-co", "--exclude-standard"], { timeout: 8000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (error, out) =>
      resolve(error ? null : String(out).split("\n").map((line) => line.trim()).filter(Boolean))),
  ).then((list) => list ?? walkFiles(cwd));
  fileLists.set(cwd, { at: Date.now(), promise });
  return promise;
}
function walkFiles(root) {
  let out = [];
  let skip = new Set(["node_modules", ".git", "build", "dist", ".gradle", ".idea", "out", "target", "__pycache__", ".venv"]);
  let walk = (dir, rel) => {
    if (out.length >= 50000) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (let entry of entries) {
      if (entry.isDirectory()) {
        if (!skip.has(entry.name)) walk(path.join(dir, entry.name), rel + entry.name + "/");
      } else out.push(rel + entry.name);
    }
  };
  walk(root, "");
  return out;
}
/** The files matching q (its letters in order), best first: a name hit, then a short path. */
async function findFiles(ctx, sessionId, q) {
  let all = await projectFiles(cwdOf(ctx, sessionId));
  let needle = String(q ?? "").toLowerCase();
  let scored = [];
  for (let file of all) {
    let lower = file.toLowerCase();
    let name = lower.slice(lower.lastIndexOf("/") + 1);
    let score;
    if (!needle) score = file.length;
    else if (name.startsWith(needle)) score = file.length;
    else if (name.includes(needle)) score = 1000 + file.length;
    else if (lower.includes(needle)) score = 2000 + file.length;
    else {
      let at = 0;
      for (let ch of needle) {
        at = lower.indexOf(ch, at);
        if (at < 0) break;
        at++;
      }
      if (at < 0) continue;
      score = 4000 + file.length;
    }
    scored.push([score, file]);
  }
  scored.sort((a, b) => a[0] - b[0]);
  return scored.slice(0, 40).map(([, file]) => file);
}
/** A path inside the session's folder, or an error: the phone never reaches past it. */
function insideCwd(ctx, sessionId, rel) {
  let cwd = path.resolve(cwdOf(ctx, sessionId));
  let full = path.resolve(cwd, String(rel ?? ""));
  if (full !== cwd && !full.toLowerCase().startsWith(cwd.toLowerCase() + path.sep)) throw Error("outside the session's folder");
  return full;
}
function listDir(ctx, sessionId, rel) {
  let full = insideCwd(ctx, sessionId, rel);
  return fs.readdirSync(full, { withFileTypes: true })
    .filter((entry) => entry.name !== ".git")
    .map((entry) => {
      let size = 0;
      if (!entry.isDirectory()) {
        try {
          size = fs.statSync(path.join(full, entry.name)).size;
        } catch {}
      }
      return { name: entry.name, dir: entry.isDirectory(), size };
    })
    .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) : a.dir ? -1 : 1));
}
/** A file the phone names: relative to the session's folder (a link may climb out of it with ..), or as given when
 * absolute. Absolute paths reach any file, so refusing a relative one that leaves the folder protected nothing. */
function namedFile(ctx, sessionId, wanted) {
  let rel = String(wanted ?? "");
  return path.isAbsolute(rel) ? path.resolve(rel) : path.resolve(cwdOf(ctx, sessionId), rel);
}
/**
 * Where a file named in a conversation is: as given when the session's folder has it, else the full path of the newest
 * file of that name the conversation wrote, read or sent. Claude often names a file it made elsewhere (a temporary
 * folder) by its bare name, which the phone shows as a link.
 */
async function whereFile(ctx, sessionId, wanted) {
  if (fs.existsSync(namedFile(ctx, sessionId, wanted))) return wanted;
  let plain = (file) => file.replace(/\\/g, "/").toLowerCase();
  let tail = `/${plain(wanted).replace(/^(\.\/)+/, "")}`;
  let { messages = [] } = (await call(ctx, "LocalSessions", "getTranscriptTail", sessionId, 400)) ?? {};
  for (let message of [...messages].reverse()) {
    let content = message?.message?.content;
    for (let block of Array.isArray(content) ? content : []) {
      if (block?.type !== "tool_use") continue;
      let { file_path, files } = block.input ?? {};
      for (let file of [file_path, ...(Array.isArray(files) ? files : [])]) {
        if (typeof file === "string" && path.isAbsolute(file) && plain(file).endsWith(tail) && fs.existsSync(file)) return file;
      }
    }
  }
  throw Error(`${wanted} is not in this session's folder, and the conversation has no such file elsewhere`);
}
function readFile(ctx, sessionId, rel) {
  let full = namedFile(ctx, sessionId, rel);
  let size = fs.statSync(full).size;
  let fd = fs.openSync(full, "r");
  let buffer = Buffer.alloc(Math.min(size, 400 * 1024));
  fs.readSync(fd, buffer, 0, buffer.length, 0);
  fs.closeSync(fd);
  let binary = buffer.subarray(0, 8000).includes(0);
  return { size, clipped: size > buffer.length, binary, text: binary ? "" : buffer.toString("utf8") };
}
/** A file from the phone, kept on the desktop (powertoys\\mobile\\uploads); its path goes into the message as @path. */
function saveUpload(p) {
  let dir = path.join(process.env.APPDATA ?? "", "Claude", "powertoys", "mobile", "uploads");
  fs.mkdirSync(dir, { recursive: true });
  let name = String(p.name ?? "file").replace(/[\\/:*?"<>|\x00-\x1f\s]/g, "_").slice(-120) || "file";
  let full = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${name}`);
  if (!p.blob) throw Error("no file bytes");
  fs.writeFileSync(full, p.blob);
  return full;
}

// A video clip from the phone (already uploaded): ffmpeg takes one frame a second (at most 30, 960 px wide), and the
// frames go to the session with the message, as pictures, with the clip's path so Claude can look further.
async function sendClip(ctx, p) {
  let clip = String(p.path ?? "");
  if (!clip || !fs.existsSync(clip)) throw Error("the clip is not on the desktop");
  let dir = `${clip}.frames`;
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  await new Promise((resolve, reject) => {
    require("child_process").execFile("ffmpeg", ["-hide_banner", "-loglevel", "error", "-i", clip, "-vf", "fps=1,scale='min(960,iw)':-2", "-frames:v", "30", "-q:v", "4", path.join(dir, "f%02d.jpg")],
      { windowsHide: true, timeout: 120000 }, (error, _out, stderr) => (error ? reject(Error(`ffmpeg: ${String(stderr || error.message).trim().slice(0, 300)}`)) : resolve()));
  });
  let frames = fs.readdirSync(dir).filter((name) => name.endsWith(".jpg")).sort();
  if (!frames.length) throw Error("ffmpeg took no frames from the clip");
  let images = frames.map((name, i) => ({ base64: fs.readFileSync(path.join(dir, name)).toString("base64"), mimeType: "image/jpeg", filename: `frame-${i + 1}s.jpg` }));
  let note = `Video clip from my phone: ${clip} (${frames.length} frames attached, one a second; all frames in ${dir}).`;
  let text = [String(p.text ?? "").trim(), note].filter(Boolean).join("\n\n");
  await call(ctx, "LocalSessions", "sendMessage", p.id, text, images);
  return { frames: frames.length, dir };
}


// --- Desktop tools (wave 4, phase 3).
const { execFile } = require("child_process");
const run = (file, args, ms = 30000) => new Promise((resolve, reject) =>
  execFile(file, args, { windowsHide: true, timeout: ms, maxBuffer: 8 << 20 }, (error, out, err) => (error ? reject(Error(String(err || error.message).trim().slice(0, 400))) : resolve(String(out)))));


// --- Workflows (wave 4, phase 5). A running Workflow's progress comes to the desktop's window as task_progress and
// task_notification messages carrying workflow_progress (workflow_phase and workflow_agent entries, each a full
// snapshot of that phase or agent). The bridge watches what the window is sent, keeps each run's latest entries, and
// tells the phones. Finished runs are read from the CLI's own record, <projects>/<slug>/<cli session>/workflows/*.json.
const workflowRuns = (globalThis.__relayWorkflows ??= new Map()); // task id -> { sessionId, taskId, status, description, updatedAt, entries: Map }
function findIn(value, test, depth = 0) {
  if (!value || typeof value !== "object" || depth > 5) return null;
  if (test(value)) return value;
  for (let child of Array.isArray(value) ? value : Object.values(value)) {
    let found = findIn(child, test, depth + 1);
    if (found) return found;
  }
  return null;
}
function sessionIdIn(args) {
  let holder = findIn(args, (v) => typeof v.sessionId === "string" && v.sessionId.startsWith("local_"));
  if (holder) return holder.sessionId;
  for (let arg of args) if (typeof arg === "string" && /^local_[0-9a-f-]{36}$/.test(arg)) return arg;
  return null;
}
function workflowListener(channel, args) {
  let message = findIn(args, (v) => Array.isArray(v.workflow_progress) && (v.subtype === "task_progress" || v.subtype === "task_notification"));
  if (!message) return;
  let taskId = message.task_id ?? message.taskId ?? "";
  if (!taskId) return;
  let run = workflowRuns.get(taskId);
  if (!run) {
    run = { sessionId: sessionIdIn(args), taskId, status: "running", description: "", updatedAt: 0, entries: new Map() };
    workflowRuns.set(taskId, run);
  }
  run.sessionId ??= sessionIdIn(args);
  if (message.description) run.description = message.description;
  if (message.summary) run.summary = message.summary;
  if (message.usage) run.usage = message.usage;
  if (message.subtype === "task_notification") run.status = message.status ?? "completed";
  for (let entry of message.workflow_progress) run.entries.set(`${entry.type}:${entry.index}`, { ...run.entries.get(`${entry.type}:${entry.index}`), ...entry });
  run.updatedAt = Date.now();
  // Runs finished an hour ago are dropped; the CLI's record has them.
  for (let [id, other] of workflowRuns) if (other.status !== "running" && Date.now() - other.updatedAt > 3600000) workflowRuns.delete(id);
  broadcast("relay:workflow", [{ sessionId: run.sessionId, taskId }]);
}
function installWorkflowListener() {
  if (globalThis.__relayWorkflowListener) listeners.delete(globalThis.__relayWorkflowListener);
  globalThis.__relayWorkflowListener = workflowListener;
  listeners.add(workflowListener);
}
function workflowView(run) {
  let entries = [...run.entries.values()];
  let phases = entries.filter((e) => e.type === "workflow_phase").sort((a, b) => a.index - b.index);
  let agents = entries.filter((e) => e.type === "workflow_agent").sort((a, b) => a.index - b.index).map((a) => ({
    index: a.index, label: a.label ?? "", phase: a.phaseTitle ?? "", phaseIndex: a.phaseIndex ?? 0, state: a.state ?? "", model: a.model ?? "",
    tokens: a.tokens ?? 0, toolCalls: a.toolCalls ?? 0, lastTool: a.lastToolName ?? "", durationMs: a.durationMs ?? (a.startedAt ? Date.now() - a.startedAt : 0),
    result: clip(String(a.resultPreview ?? ""), 600), error: clip(String(a.error ?? ""), 400),
  }));
  return {
    taskId: run.taskId, sessionId: run.sessionId, status: run.status, name: run.workflowName ?? run.description ?? "", summary: run.summary ?? "",
    phases: phases.map((p) => ({ index: p.index, title: p.title ?? "", detail: p.detail ?? "" })), agents,
    tokens: agents.reduce((sum, a) => sum + a.tokens, 0), toolCalls: agents.reduce((sum, a) => sum + a.toolCalls, 0),
    durationMs: run.durationMs ?? 0, updatedAt: run.updatedAt, live: run.live !== false,
  };
}
function finishedWorkflowRecords(session) {
  let projects = path.join(process.env.USERPROFILE ?? "", ".claude", "projects");
  let out = [];
  for (let cli of new Set([session?.cliSessionId, ...(session?.cliSessionIds ?? [])].filter(Boolean))) {
    let dir;
    try {
      dir = fs.readdirSync(projects).map((p) => path.join(projects, p, cli, "workflows")).find((d) => fs.existsSync(d));
    } catch {}
    if (!dir) continue;
    for (let name of fs.readdirSync(dir).filter((n) => n.endsWith(".json"))) {
      try {
        let record = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
        let run = { sessionId: session.sessionId, taskId: record.taskId ?? record.runId, status: record.status ?? "completed", description: record.summary ?? "",
          workflowName: record.workflowName, summary: record.summary, durationMs: record.durationMs, updatedAt: Date.parse(record.timestamp) || 0, live: false,
          entries: new Map((record.workflowProgress ?? []).map((e) => [`${e.type}:${e.index}`, e])) };
        out.push(workflowView(run));
      } catch {}
    }
  }
  return out;
}
async function workflows(ctx, p) {
  let sm = ctx.sessionManager();
  let session = p.id ? sm.sessions?.get?.(p.id) : null;
  let live = [...workflowRuns.values()].filter((run) => !p.id || run.sessionId === p.id).map(workflowView);
  let done = session ? finishedWorkflowRecords(session).filter((d) => !live.some((l) => l.taskId === d.taskId)) : [];
  return [...live, ...done].sort((a, b) => (a.status === "running") - (b.status === "running") || a.updatedAt - b.updatedAt).reverse().slice(0, 20);
}
async function workflowStop(ctx, p) {
  if (!p.id || !p.taskId) throw Error("no session or task");
  await ctx.sessionManager().sendTaskCommand(p.id, { subtype: "stop_task", task_id: String(p.taskId) });
  return true;
}

// --- Metrics and notify rules (wave 4, phase 5). A rule: a session (or every session), a regex with one number group
// over assistant text and tool results, and a condition. New messages are scanned every 30 s; the series and rules
// live in metrics.json, and a rule that fires raises a phone alert.
const METRICS = path.join(process.env.APPDATA ?? "", "Claude", "powertoys", "mobile", "metrics.json");
function readMetrics() {
  try {
    let data = JSON.parse(fs.readFileSync(METRICS, "utf8"));
    return { rules: data.rules ?? [], series: data.series ?? {}, seen: data.seen ?? {} };
  } catch {
    return { rules: [], series: {}, seen: {} };
  }
}
function writeMetrics(data) {
  fs.mkdirSync(path.dirname(METRICS), { recursive: true });
  fs.writeFileSync(METRICS, JSON.stringify(data));
}
function messageText(message) {
  let content = message?.message?.content;
  if (typeof content === "string") return message.type === "assistant" ? content : "";
  if (!Array.isArray(content)) return "";
  return content.map((block) => {
    if (block?.type === "text" && message.type === "assistant") return block.text ?? "";
    if (block?.type === "tool_result") return typeof block.content === "string" ? block.content : Array.isArray(block.content) ? block.content.map((c) => c?.text ?? "").join("\n") : "";
    return "";
  }).join("\n");
}
function fires(rule, value, previous) {
  let limit = Number(rule.value);
  switch (rule.condition) {
    case "below": return value < limit;
    case "above": return value > limit;
    case "changed": return previous != null && value !== previous;
    case "regression": return previous != null && value - previous > (Number.isFinite(limit) ? limit : 0);
    default: return false;
  }
}
let metricsBusy = false;
async function metricsTick(ctx) {
  if (metricsBusy) return;
  let data = readMetrics();
  if (!data.rules.length) return;
  metricsBusy = true;
  try {
    let sessions = ((await call(ctx, "LocalSessions", "getAll").catch(() => [])) ?? []).filter((s) => !s.isArchived);
    let changed = false;
    for (let session of sessions) {
      let rules = data.rules.filter((r) => !r.sessionId || r.sessionId === session.sessionId);
      if (!rules.length) continue;
      let mark = data.seen[session.sessionId];
      let activity = session.lastActivityAt ?? 0;
      if (mark && mark.activity >= activity) continue;
      let page = await call(ctx, "LocalSessions", "getTranscriptTail", session.sessionId, mark ? 80 : 20).catch(() => null);
      let messages = page?.messages ?? [];
      // Only what came after the last message seen; the first look at a session only marks where it is.
      let start = mark ? messages.findIndex((m) => m.uuid === mark.uuid) + 1 : messages.length;
      if (mark && start === 0) start = Math.max(0, messages.findIndex((m) => String(m.timestamp ?? "") > (mark.at ?? "")));
      for (let message of messages.slice(start)) {
        let text = messageText(message);
        if (!text) continue;
        for (let rule of rules) {
          let regex;
          try { regex = new RegExp(rule.regex, "gi"); } catch { continue; }
          let last = null;
          for (let match of text.matchAll(regex)) {
            let group = match.slice(1).find((g) => g != null) ?? match[0];
            let value = Number(String(group).replace(/,/g, ""));
            if (Number.isFinite(value)) last = value;
          }
          if (last == null) continue;
          let series = (data.series[rule.id] ??= []);
          let previous = series.length ? series[series.length - 1].v : null;
          series.push({ t: Date.parse(message.timestamp) || Date.now(), v: last, s: session.sessionId });
          if (series.length > 500) series.splice(0, series.length - 500);
          changed = true;
          if (fires(rule, last, previous)) {
            ctx.events.emit("alert", {
              key: `metric:${rule.id}:${message.uuid ?? Date.now()}`,
              title: `${rule.name}: ${last}`,
              text: `${session.title || "Code session"} · ${rule.condition}${rule.condition === "changed" ? "" : ` ${rule.value}`}${previous != null ? ` (was ${previous})` : ""}`,
              sessionId: session.sessionId,
            });
          }
        }
      }
      let tail = messages.filter((m) => m.uuid).pop(); // system messages at the end carry no uuid
      data.seen[session.sessionId] = { uuid: tail?.uuid ?? mark?.uuid, at: tail?.timestamp ?? mark?.at, activity };
      changed = true;
    }
    if (changed) writeMetrics(data);
  } catch (caught) {
    ctx.warn(`relay: metrics: ${caught.message}`);
  } finally {
    metricsBusy = false;
  }
}
function metricsSave(p) {
  let data = readMetrics();
  if (p.remove) {
    data.rules = data.rules.filter((r) => r.id !== p.remove);
    delete data.series[p.remove];
  } else {
    let rule = p.rule ?? {};
    new RegExp(rule.regex); // a bad pattern is refused here, with its error
    if (!String(rule.name ?? "").trim()) throw Error("the rule needs a name");
    if (!["below", "above", "changed", "regression"].includes(rule.condition)) throw Error("unknown condition");
    let entry = { id: rule.id || `m${Date.now().toString(36)}`, name: String(rule.name).trim(), regex: String(rule.regex), sessionId: rule.sessionId || null,
      condition: rule.condition, value: Number(rule.value ?? 0) };
    data.rules = [...data.rules.filter((r) => r.id !== entry.id), entry];
  }
  writeMetrics(data);
  return data.rules;
}

// --- Git and PRs (wave 4, phase 6).
// gh runs with each account's token in GH_TOKEN, so the active account is never switched. Tokens stay in memory.
const GH_ACCOUNTS = []; // your accounts, as `gh auth status` lists them
const ghTokens = new Map();
async function ghToken(account) {
  if (!ghTokens.has(account)) ghTokens.set(account, (await run("gh", ["auth", "token", "--user", account], 15000)).trim());
  return ghTokens.get(account);
}
const ghAs = (account, args, ms = 30000) => ghToken(account).then((token) => new Promise((resolve, reject) =>
  execFile("gh", args, { windowsHide: true, timeout: ms, maxBuffer: 16 << 20, env: { ...process.env, GH_TOKEN: token } },
    (error, out, err) => (error ? reject(Error(String(err || error.message).trim().slice(0, 400))) : resolve(String(out))))));
const git = (cwd, args, ms = 20000) => run("git", ["-C", cwd, ...args], ms);

/** The checklist in a PR body: every "- [ ]" / "- [x]" line, and whether the two manual-testing boxes are ticked. */
function checklistOf(body) {
  let items = [...String(body ?? "").matchAll(/^\s*[-*]\s*\[( |x|X)\]\s*(.+)$/gm)].map((m) => ({ done: m[1] !== " ", text: m[2].trim() }));
  let manual = items.filter((i) => /tested in local|dev environment|manual verification/i.test(i.text));
  return { items, manualTicked: manual.length > 0 && manual.every((i) => i.done), manualFound: manual.length };
}
function rollup(checks) {
  let list = (checks ?? []).map((c) => ({ name: c.name ?? c.context ?? "", state: String(c.conclusion || c.state || c.status || "").toLowerCase(), url: c.detailsUrl ?? c.targetUrl ?? "" }));
  let failed = list.filter((c) => /failure|error|cancelled|timed_out|action_required/.test(c.state)).length;
  let pending = list.filter((c) => /pending|queued|in_progress|expected|waiting/.test(c.state) || c.state === "").length;
  return { checks: list, failed, pending, passed: list.length - failed - pending };
}
let inboxCache = null;
async function prInbox(ctx, p) {
  if (inboxCache && !p.refresh && Date.now() - inboxCache.at < 120000) return inboxCache.value;
  let bound = new Map(); // url -> { sessionId, autoFix, title }
  for (let session of (await call(ctx, "LocalSessions", "getAll").catch(() => [])) ?? []) {
    for (let pr of session.prs ?? []) {
      let url = String(pr.url ?? pr.htmlUrl ?? "").toLowerCase();
      if (url) bound.set(url, { sessionId: session.sessionId, autoFix: pr.autoFix === true, title: session.title ?? "" });
    }
  }
  let out = [], problems = [];
  for (let account of GH_ACCOUNTS) {
    let found;
    try {
      found = JSON.parse(await ghAs(account, ["search", "prs", "--author", "@me", "--state", "open", "--limit", "60", "--json", "number,title,url,repository,isDraft,labels,updatedAt,body"]));
    } catch (error) {
      problems.push(`${account}: ${error.message}`);
      continue;
    }
    let details = await Promise.all(found.map((pr) => ghAs(account, ["pr", "view", pr.url, "--json", "statusCheckRollup,reviewDecision,mergeStateStatus,comments"], 30000)
      .then((t) => JSON.parse(t)).catch(() => ({}))));
    found.forEach((pr, i) => {
      if (out.some((o) => o.url === pr.url)) return;
      let labels = (pr.labels ?? []).map((l) => l.name);
      let checklist = checklistOf(pr.body);
      let checks = rollup(details[i].statusCheckRollup);
      let link = bound.get(pr.url.toLowerCase());
      out.push({
        account, url: pr.url, number: pr.number, title: pr.title, repo: pr.repository?.nameWithOwner ?? "", draft: pr.isDraft === true, labels, updatedAt: pr.updatedAt,
        checklist: checklist.items, review: details[i].reviewDecision ?? "", mergeState: details[i].mergeStateStatus ?? "", comments: (details[i].comments ?? []).length,
        checks: checks.checks, failed: checks.failed, pending: checks.pending, passed: checks.passed,
        flags: [!pr.isDraft && "not a draft", !labels.includes("self reviewed") && "no \"self reviewed\" label", checklist.manualFound && !checklist.manualTicked && "manual-testing boxes not ticked"].filter(Boolean),
        sessionId: link?.sessionId ?? null, sessionTitle: link?.title ?? "", autoFix: link?.autoFix ?? false,
      });
    });
  }
  let value = { prs: out.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))), problems };
  inboxCache = { at: Date.now(), value };
  return value;
}
async function prDetail(p) {
  let data = JSON.parse(await ghAs(p.account, ["pr", "view", String(p.url), "--json", "title,body,comments,reviews,statusCheckRollup,isDraft,labels,headRefName,baseRefName"]));
  return {
    title: data.title, body: clip(data.body ?? "", 20000), draft: data.isDraft, head: data.headRefName, base: data.baseRefName,
    labels: (data.labels ?? []).map((l) => l.name), checks: rollup(data.statusCheckRollup).checks,
    comments: [...(data.comments ?? []).map((c) => ({ who: c.author?.login ?? "", at: c.createdAt, text: clip(c.body ?? "", 4000), kind: "comment" })),
      ...(data.reviews ?? []).filter((r) => r.body || r.state !== "COMMENTED").map((r) => ({ who: r.author?.login ?? "", at: r.submittedAt, text: clip(r.body ?? "", 4000), kind: r.state.toLowerCase() }))]
      .sort((a, b) => String(a.at).localeCompare(String(b.at))),
  };
}
async function prReady(p) {
  await ghAs(p.account, ["pr", "ready", String(p.url)]);
  inboxCache = null;
  return true;
}

/** Session details: the repo's owner, the gh account that can push there, ahead/behind its upstream and the last push. */
async function repoState(ctx, p) {
  let cwd = cwdOf(ctx, p.id);
  let branch = (await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "")).trim();
  if (!branch) return { repo: "" };
  let url = (await git(cwd, ["config", "--get", "remote.origin.url"]).catch(() => "")).trim();
  let repo = /[:/]([^/:]+\/[^/]+?)(?:\.git)?$/.exec(url)?.[1] ?? "";
  let upstream = (await git(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]).catch(() => "")).trim();
  // No upstream set: the same branch on origin, when there is one.
  if (!upstream && (await git(cwd, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`]).catch(() => "")).trim()) upstream = `origin/${branch}`;
  let [behind, ahead] = upstream ? (await git(cwd, ["rev-list", "--left-right", "--count", `${upstream}...HEAD`]).catch(() => "0 0")).trim().split(/\s+/).map(Number) : [0, 0];
  let pushLine = upstream ? (await git(cwd, ["reflog", "show", "--date=iso-strict", "-n", "30", "--format=%gd|%gs", `refs/remotes/${upstream}`]).catch(() => "")).split("\n").find((l) => /update by push/.test(l)) : "";
  let lastPush = /\{([^}]+)\}/.exec(pushLine ?? "")?.[1] ?? "";
  let accounts = [];
  if (/github\.com/i.test(url) && repo) {
    for (let account of GH_ACCOUNTS) {
      let push = await ghAs(account, ["api", `repos/${repo}`, "--jq", ".permissions.push"], 15000).then((t) => t.trim() === "true").catch(() => false);
      accounts.push({ account, push });
    }
  }
  let active = (await run("gh", ["api", "user", "--jq", ".login"], 15000).catch(() => "")).trim();
  return { repo, owner: repo.split("/")[0] ?? "", url: url.replace(/\/\/[^@/]+@/, "//"), branch, upstream, ahead, behind, lastPush, accounts, activeAccount: active,
    pushesAs: accounts.find((a) => a.push && a.account === active)?.account ?? accounts.find((a) => a.push)?.account ?? "" };
}

/** The repo's history with the graph lanes; each commit's signature state. */
async function gitLog(ctx, p) {
  let cwd = cwdOf(ctx, p.id);
  let out = await git(cwd, ["log", "--graph", "--date-order", "-n", String(Math.min(Number(p.limit) || 200, 400)), "--format=\x1f%H\x1f%h\x1f%G?\x1f%an\x1f%aI\x1f%s\x1f%D", ...(p.all ? ["--all"] : [])], 30000);
  return out.split(/\r?\n/).map((line) => {
    let [graph, sha, short, sig, author, at, subject, refs] = line.split("\x1f");
    return sha ? { graph: graph.replace(/\s+$/, ""), sha, short, sig, author, at, subject, refs } : { graph: line.replace(/\s+$/, "") };
  });
}
async function gitShow(ctx, p) {
  let cwd = cwdOf(ctx, p.id);
  let sha = String(p.sha ?? "");
  if (!/^[0-9a-f]{4,40}$/i.test(sha)) throw Error("not a commit id");
  let [head, stat] = await Promise.all([
    git(cwd, ["show", "-s", "--format=%H%n%an <%ae>%n%aI%n%G? %GS%n%B", sha]),
    git(cwd, ["show", "--format=", "--numstat", sha]),
  ]);
  let [full, author, at, signature, ...message] = head.split(/\r?\n/);
  let files = stat.trim().split("\n").filter(Boolean).map((l) => { let [add, del, ...rest] = l.split("\t"); return { path: rest.join("\t"), add: Number(add) || 0, del: Number(del) || 0 }; });
  let patch = "";
  if (p.path) patch = clip(await git(cwd, ["show", "--format=", sha, "--", String(p.path)], 30000), 200000);
  return { sha: full, author, at, signature, message: message.join("\n").trim(), files, patch };
}
async function gitFileAt(ctx, p) {
  let cwd = cwdOf(ctx, p.id);
  let sha = String(p.sha ?? "");
  if (!/^[0-9a-f]{4,40}$/i.test(sha)) throw Error("not a commit id");
  let text = await git(cwd, ["show", `${sha}:${String(p.path).replace(/\\/g, "/")}`], 30000);
  return { text: clip(text, 400000), clipped: text.length > 400000, size: text.length };
}

// --- CAD (wave 4, phase 7). The phone draws STL, 3MF and GLB itself; a STEP is turned into a GLB here first, by the
// text-to-cad cad tool (`cad step export`), cached by path, size and time. The bytes go to the phone as a blob.
const CAD_CACHE = path.join(process.env.LOCALAPPDATA ?? "", "Claude", "powertoys", "cad-meshes");
async function cadMesh(ctx, p) {
  let full = namedFile(ctx, p.id || null, String(p.path ?? ""));
  let ext = path.extname(full).toLowerCase();
  let stat = fs.statSync(full);
  if (stat.size > 80 * 1024 * 1024) throw Error(`the file is ${Math.round(stat.size / 1048576)} MB; the phone takes up to 80 MB`);
  if ([".stl", ".3mf", ".glb"].includes(ext)) return { meta: { kind: ext.slice(1), name: path.basename(full), size: stat.size }, bytes: fs.readFileSync(full) };
  if (![".step", ".stp"].includes(ext)) throw Error(`not a model the phone can show: ${ext || "no extension"}`);
  let key = require("crypto").createHash("sha1").update(`${full}|${stat.size}|${stat.mtimeMs}`).digest("hex").slice(0, 16);
  let glb = path.join(CAD_CACHE, `${key}.glb`);
  if (!fs.existsSync(glb)) {
    fs.mkdirSync(CAD_CACHE, { recursive: true });
    await run("cad", ["step", "export", full, glb], 300000);
  }
  return { meta: { kind: "glb", name: path.basename(full), from: "step", size: fs.statSync(glb).size }, bytes: fs.readFileSync(glb) };
}

// --- Sessions (wave 4, phase 8): search with filters, artifacts, the desktop's scheduled tasks.
/** The desktop's search, then by project, date range, your own messages only, and sessions that used a tool. */
async function searchFiltered(ctx, p) {
  let q = String(p.q ?? "").trim();
  if (!q && !p.tool) return [];
  let sessions = new Map(((await call(ctx, "LocalSessions", "getAll").catch(() => [])) ?? []).map((s) => [s.sessionId, s]));
  let hits = q ? ((await call(ctx, "LocalSessions", "searchSessions", q)) ?? []).map((hit) => ({ id: hit.sessionId, at: hit.lastActivityAt ?? 0, snippet: hit.snippet ?? "" }))
    : [...sessions.values()].map((s) => ({ id: s.sessionId, at: s.lastActivityAt ?? 0, snippet: "" }));
  let from = Number(p.from) || 0, to = Number(p.to) || Infinity;
  let project = String(p.project ?? "").toLowerCase();
  hits = hits.filter((hit) => {
    let session = sessions.get(hit.id);
    return hit.at >= from && hit.at <= to && (!project || String(session?.cwd ?? "").toLowerCase() === project);
  });
  hits.sort((a, b) => b.at - a.at);
  if (!p.mine && !p.tool) return hits.slice(0, 100);
  // Your own messages, or a tool's use: read each session's latest 400 messages.
  let tool = String(p.tool ?? "").toLowerCase();
  let needle = q.toLowerCase();
  let out = [];
  for (let hit of hits.slice(0, 60)) {
    let page = await call(ctx, "LocalSessions", "getTranscriptTail", hit.id, 400).catch(() => null);
    let messages = page?.messages ?? [];
    if (tool && !messages.some((m) => m.type === "assistant" && (m.message?.content ?? []).some?.((b) => b?.type === "tool_use" && String(b.name ?? "").toLowerCase().includes(tool)))) continue;
    if (p.mine && needle) {
      let mineHit = messages.find((m) => m.type === "user" && !m.isMeta && userText(m).toLowerCase().includes(needle));
      if (!mineHit) continue;
      let text = userText(mineHit);
      let at = text.toLowerCase().indexOf(needle);
      hit = { ...hit, snippet: text.slice(Math.max(0, at - 60), at + 120) };
    }
    out.push(hit);
  }
  return out;
}
async function artifactsList(ctx) {
  let all = (await call(ctx, "CoworkArtifacts", "getAllArtifacts").catch(() => [])) ?? [];
  let list = Array.isArray(all) ? all : all.artifacts ?? [];
  return Promise.all(list.slice(0, 60).map(async (a) => ({
    id: String(a.id ?? a.artifactId ?? ""), name: String(a.name ?? a.title ?? a.id ?? ""), updatedAt: a.updatedAt ?? a.lastModifiedAt ?? a.createdAt ?? 0,
    starred: a.starred === true, sessionId: a.lastModifiedSessionId ?? a.sessionId ?? null,
    thumbnail: await call(ctx, "CoworkArtifacts", "getArtifactThumbnail", String(a.id ?? a.artifactId ?? "")).then((t) => (typeof t === "string" && t.startsWith("data:image") && t.length < 400000 ? t : null)).catch(() => null),
  })));
}
/** The next time a 5-field cron expression fires after `after` (local time), or 0 when none within a year. */
function cronNext(expression, after = Date.now()) {
  let fields = String(expression ?? "").trim().split(/\s+/);
  if (fields.length !== 5) return 0;
  let ranges = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];
  let sets = fields.map((field, i) => {
    let set = new Set();
    for (let part of field.split(",")) {
      let [range, step] = part.split("/");
      let [lo, hi] = range === "*" ? ranges[i] : range.split("-").map(Number);
      if (hi === undefined) hi = step ? ranges[i][1] : lo;
      for (let v = lo; v <= hi; v += Number(step) || 1) set.add(i === 4 && v === 7 ? 0 : v);
    }
    return set;
  });
  let restrictedDay = fields[2] !== "*", restrictedWeekday = fields[4] !== "*";
  let t = new Date(after);
  t.setSeconds(0, 0);
  t.setMinutes(t.getMinutes() + 1);
  for (let i = 0; i < 527040; i++) {
    let dayOk = restrictedDay && restrictedWeekday ? sets[2].has(t.getDate()) || sets[4].has(t.getDay()) : sets[2].has(t.getDate()) && sets[4].has(t.getDay());
    if (sets[3].has(t.getMonth() + 1) && dayOk && sets[1].has(t.getHours()) && sets[0].has(t.getMinutes())) return t.getTime();
    t.setMinutes(t.getMinutes() + 1);
  }
  return 0;
}
async function scheduledTasks(ctx) {
  let all = (await call(ctx, "CCDScheduledTasks", "getAllScheduledTasks")) ?? [];
  let sessions = ((await call(ctx, "LocalSessions", "getAll").catch(() => [])) ?? []);
  return (Array.isArray(all) ? all : all.tasks ?? []).map((task) => {
    let runs = sessions.filter((s) => s.scheduledTaskId === task.id).sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
    let last = runs[0];
    return {
      id: task.id, name: task.displayName ?? task.id, description: task.description ?? "", cron: task.cronExpression ?? "", enabled: task.enabled === true,
      lastRunAt: task.lastRunAt ?? "", nextRunAt: task.enabled ? cronNext(task.cronExpression) : 0, cwd: task.cwd ?? "",
      lastSession: last ? { id: last.sessionId, title: last.title ?? "", status: fleetStatus(last) } : null, runs: runs.length,
    };
  });
}
function fleetStatus(session) {
  return session.postTurnSummary?.status_category ?? (session.error ? "error" : session.turnRunning ? "running" : "");
}

/** The session's subagents (Agent/Task calls), from its message buffer: what each does, its steps, its last move. */
function agentsOf(ctx, sessionId) {
  let session = ctx.sessionManager?.()?.sessions?.get(sessionId);
  if (!session) throw Error("no such session");
  let agents = new Map();
  for (let message of session.messageBuffer ?? []) {
    let content = message?.message?.content;
    if (!Array.isArray(content)) continue;
    let parent = message.parent_tool_use_id;
    if (!parent && message.type === "assistant") {
      for (let block of content) {
        if (block?.type === "tool_use" && (block.name === "Agent" || block.name === "Task")) {
          agents.set(block.id, { id: block.id, text: String(block.input?.description ?? ""), kind: String(block.input?.subagent_type ?? ""), background: block.input?.run_in_background === true, steps: 0, last: "", done: false, err: false, task: "" });
        }
      }
    } else if (!parent && message.type === "user") {
      for (let block of content) {
        let agent = block?.type === "tool_result" ? agents.get(block.tool_use_id) : null;
        if (agent) {
          agent.done = true;
          agent.err = block.is_error === true;
        }
      }
    } else if (parent && agents.has(parent) && message.type === "assistant") {
      let agent = agents.get(parent);
      for (let block of content) {
        if (block?.type === "tool_use") {
          agent.steps++;
          let input = block.input ?? {};
          agent.last = `${block.name}: ${clip(String(input.command ?? input.file_path ?? input.pattern ?? input.description ?? input.url ?? ""), 160)}`;
        } else if (block?.type === "text" && block.text?.trim()) agent.last = clip(block.text.trim(), 200);
      }
    }
  }
  // A background agent's call returns at once; it runs on as one of the session's background tasks.
  for (let task of session.backgroundTasks ?? []) {
    let agent = [...agents.values()].find((a) => a.background && a.text && a.text === task.description);
    if (agent) {
      agent.done = false;
      agent.task = task.taskId;
    }
  }
  return [...agents.values()];
}

const MEDIA_TYPES = {
  ".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".mkv": "video/x-matroska", ".avi": "video/x-msvideo",
  ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".wav": "audio/wav", ".ogg": "audio/ogg", ".flac": "audio/flac",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".pdf": "application/pdf",
  ".svg": "image/svg+xml", ".ico": "image/x-icon", ".bmp": "image/bmp",
  // The phone's HTML viewer loads a page's own styles, scripts and fonts through this route.
  ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".md": "text/markdown; charset=utf-8", ".txt": "text/plain; charset=utf-8", ".csv": "text/csv; charset=utf-8", ".xml": "application/xml; charset=utf-8",
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
};

// --- Terminal: a shell in the session's folder through the desktop's own terminal manager. Its key is
// <session>::phone, so it is a terminal of that session's, next to the desktop pane's.
const ptyKeyOf = (sessionId) => `${sessionId}::phone`;
async function ptyStart(ctx, p, subscribe) {
  let key = ptyKeyOf(p.id);
  subscribe(key);
  let result = await call(ctx, "LocalSessions", "startShellPty", key, Number(p.cols) || 80, Number(p.rows) || 24, undefined, undefined, false, { folder: cwdOf(ctx, p.id) });
  return { key, ok: result?.ok !== false, error: result?.error ?? result?.reason ?? null };
}

// --- Preview: the session folder's .claude/launch.json servers, started and kept here.
const previews = (globalThis.__relayPreviews ??= new Map()); // "<cwd>|<name>" -> { child, port, log }
function launchConfigs(ctx, sessionId) {
  let file = path.join(cwdOf(ctx, sessionId), ".claude", "launch.json");
  let configs = [];
  try {
    configs = JSON.parse(fs.readFileSync(file, "utf8")).configurations ?? [];
  } catch {}
  let cwd = cwdOf(ctx, sessionId);
  return configs.map((config) => {
    let running = previews.get(`${cwd}|${config.name}`);
    return { name: String(config.name), port: Number(config.port) || 0, command: [config.runtimeExecutable, ...(config.runtimeArgs ?? [])].filter(Boolean).join(" "), url: config.url ?? "", running: !!running && running.child.exitCode === null };
  });
}
function previewStart(ctx, p) {
  let cwd = cwdOf(ctx, p.id);
  let file = path.join(cwd, ".claude", "launch.json");
  let config = (JSON.parse(fs.readFileSync(file, "utf8")).configurations ?? []).find((c) => c.name === p.name);
  if (!config) throw Error(`no "${p.name}" in .claude/launch.json`);
  let key = `${cwd}|${config.name}`;
  let running = previews.get(key);
  if (running && running.child.exitCode === null) return { port: Number(config.port) || 0 };
  let entry = { log: "", port: Number(config.port) || 0 };
  // Through cmd (npm, pnpm and the like are .cmd files): an argument with spaces or cmd's operators goes in quotes.
  let command = [config.runtimeExecutable, ...(config.runtimeArgs ?? [])].map((part) => (/[\s&<>|^()"]/.test(String(part)) ? `"${String(part).replace(/"/g, '""')}"` : String(part))).join(" ");
  entry.child = require("child_process").spawn(command, { cwd: config.cwd ? path.resolve(cwd, config.cwd) : cwd, shell: true, windowsHide: true, env: { ...process.env, ...(config.env ?? {}) } });
  let keep = (chunk) => (entry.log = (entry.log + chunk.toString("utf8")).slice(-60000));
  entry.child.stdout?.on("data", keep);
  entry.child.stderr?.on("data", keep);
  entry.child.on("exit", (code) => keep(`\n[exited ${code}]\n`));
  previews.set(key, entry);
  return { port: entry.port };
}
function previewStop(ctx, p) {
  let entry = previews.get(`${cwdOf(ctx, p.id)}|${p.name}`);
  if (entry?.child.exitCode === null) require("child_process").execFile("taskkill", ["/PID", String(entry.child.pid), "/T", "/F"], { windowsHide: true }, () => {});
  return true;
}

// --- Clipboard: text, or a picture as raw bytes. This app's clipboard API handles text only, so pictures
// go through Windows' own clipboard (PowerShell, STA) and a temporary PNG.
function clipImageScript(script) {
  return new Promise((resolve) =>
    require("child_process").execFile("powershell.exe", ["-NoProfile", "-STA", "-Command", `Add-Type -AssemblyName System.Windows.Forms, System.Drawing; ${script}`], { windowsHide: true, timeout: 15000 }, (error, out) => resolve(error ? null : String(out).trim())));
}
async function clipGet() {
  let text = String((await require("electron").clipboard.readText()) ?? "");
  if (text) return { kind: "text", text };
  let file = path.join(require("os").tmpdir(), `relay-clip-${Date.now()}.png`);
  let saved = await clipImageScript(`$i = [Windows.Forms.Clipboard]::GetImage(); if ($i) { $i.Save('${file}', [Drawing.Imaging.ImageFormat]::Png); 'ok' }`);
  if (saved !== "ok") return { kind: "empty", text: "" };
  let bytes = fs.readFileSync(file);
  fs.rmSync(file, { force: true });
  return { meta: { kind: "image", type: "image/png" }, bytes };
}
async function clipSet(ctx, p) {
  if (!p.blob) {
    await require("electron").clipboard.writeText(String(p.text ?? ""));
    return true;
  }
  let file = path.join(require("os").tmpdir(), `relay-clip-${Date.now()}.img`);
  fs.writeFileSync(file, p.blob);
  let done = await clipImageScript(`$i = [Drawing.Image]::FromFile('${file}'); [Windows.Forms.Clipboard]::SetImage($i); $i.Dispose(); 'ok'`);
  fs.rmSync(file, { force: true });
  if (done !== "ok") throw Error("Windows did not take the picture");
  return true;
}

// --- Open a file at a line in the desktop's editor (its own editor choice).
async function openEditor(ctx, p) {
  let full = namedFile(ctx, p.id, p.path);
  let editors = (await call(ctx, "LocalSessions", "getInstalledEditors", p.id ? cwdOf(ctx, p.id) : path.dirname(full)).catch(() => [])) ?? [];
  let editor = p.editor ?? editors[0]?.type ?? editors[0]?.id ?? editors[0];
  return await call(ctx, "LocalSessions", "openInEditor", full, editor, Number(p.line) || undefined, undefined, undefined);
}

// --- Search the session's changes: matching diff lines, with their file and new-file line.
async function diffSearch(ctx, p) {
  let needle = String(p.q ?? "").toLowerCase();
  if (!needle) return [];
  let out = [];
  for (let file of (await changesOf(ctx, p.id, null, true)).files ?? []) {
    let oldLine = 0;
    let newLine = 0;
    for (let line of String(file.patch ?? "").split("\n")) {
      let hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
      if (hunk) {
        oldLine = Number(hunk[1]);
        newLine = Number(hunk[2]);
        continue;
      }
      let at = line.startsWith("-") ? oldLine : newLine;
      if (line.toLowerCase().includes(needle) && !line.startsWith("+++") && !line.startsWith("---")) out.push({ path: file.path, line: at, removed: line.startsWith("-"), text: clip(line, 300) });
      if (line.startsWith("-")) oldLine++;
      else if (line.startsWith("+")) newLine++;
      else { oldLine++; newLine++; }
      if (out.length >= 300) return out;
    }
  }
  return out;
}

// --- Scheduled prompts: kept on the desktop, sent by it at their time whether or not the phone is on.
const SCHEDULES = path.join(process.env.APPDATA ?? "", "Claude", "powertoys", "mobile", "schedules.json");
function readSchedules() {
  try {
    return JSON.parse(fs.readFileSync(SCHEDULES, "utf8"));
  } catch {
    return [];
  }
}
function writeSchedules(list) {
  fs.mkdirSync(path.dirname(SCHEDULES), { recursive: true });
  fs.writeFileSync(SCHEDULES, JSON.stringify(list, null, 2));
}
/** The next time after `after` for a repeating schedule: daily, or weekdays (Mon-Fri). */
function nextRun(schedule, after) {
  let next = new Date(schedule.at);
  while (next.getTime() <= after || (schedule.repeat === "weekdays" && (next.getDay() === 0 || next.getDay() === 6))) next.setDate(next.getDate() + 1);
  return next.getTime();
}
function scheduleTick(ctx) {
  let list = readSchedules();
  let now = Date.now();
  let changed = false;
  for (let schedule of list) {
    if (schedule.at > now || schedule.done) continue;
    changed = true;
    call(ctx, "LocalSessions", "sendMessage", schedule.sid, schedule.text)
      .then(() => ctx.log(`relay: scheduled prompt ${schedule.id} sent to ${schedule.sid}`))
      .catch((caught) => ctx.warn(`relay: scheduled prompt ${schedule.id} failed: ${caught.message}`));
    schedule.last = now;
    if (schedule.repeat === "daily" || schedule.repeat === "weekdays") schedule.at = nextRun(schedule, now);
    else schedule.done = true;
  }
  if (changed) writeSchedules(list.filter((schedule) => !schedule.done));
}

// --- Usage alerts: today's cost and each session's context, against the levels set from the phone.
const ALERTS = path.join(process.env.APPDATA ?? "", "Claude", "powertoys", "mobile", "alerts.json");
function readAlerts() {
  try {
    return JSON.parse(fs.readFileSync(ALERTS, "utf8"));
  } catch {
    return { costToday: 0, contextPercent: 0, fired: {} };
  }
}
async function alertTick(ctx) {
  let alerts = readAlerts();
  if (!alerts.costToday && !alerts.contextPercent) return;
  let day = new Date().toISOString().slice(0, 10);
  alerts.fired ??= {};
  for (let key of Object.keys(alerts.fired)) if (!key.endsWith(day)) delete alerts.fired[key];
  let raise = (key, alert) => {
    if (alerts.fired[key]) return;
    alerts.fired[key] = Date.now();
    ctx.events.emit("alert", { key, ...alert });
  };
  if (alerts.costToday) {
    let today = (await pt(ctx, "usage", []).catch(() => null))?.today;
    if (today && today.cost >= alerts.costToday) raise(`cost:${day}`, { title: "Usage today", text: `$${today.cost.toFixed(2)} today, past your $${alerts.costToday} level` });
  }
  if (alerts.contextPercent) {
    // Sessions working now or active in the last 15 minutes: a quiet session's context does not grow.
    let recent = Date.now() - 15 * 60000;
    for (let session of (await call(ctx, "LocalSessions", "getAll").catch(() => [])) ?? []) {
      if (session.isArchived || !(session.turnRunning === true || (session.lastActivityAt ?? 0) > recent)) continue;
      let summary = await call(ctx, "LocalSessions", "getContextUsageSummary", session.sessionId).catch(() => null);
      if (summary?.percentage >= alerts.contextPercent) raise(`context:${session.sessionId}:${day}`, { title: session.title || "Code session", text: `Context ${summary.percentage}% full, past your ${alerts.contextPercent}% level`, sessionId: session.sessionId });
    }
  }
  fs.mkdirSync(path.dirname(ALERTS), { recursive: true });
  fs.writeFileSync(ALERTS, JSON.stringify(alerts, null, 2));
}
/** One timer for both, replaced when this file reloads. */
function startTimers(ctx) {
  clearInterval(globalThis.__relayTimers);
  globalThis.__relayTimers = setInterval(() => {
    try {
      scheduleTick(ctx);
    } catch (caught) {
      ctx.warn(`relay: schedules: ${caught.message}`);
    }
    alertTick(ctx).catch((caught) => ctx.warn(`relay: alerts: ${caught.message}`));
    metricsTick(ctx);
  }, 30000);
}

// --- One operation table for the WebSocket channel.
const OPS = {
  sessions: (ctx) => sessionList(ctx),
  transcript: async (ctx, p) => {
    let limit = Math.min(Number(p.limit) || 400, 2000);
    let page = p.before ? await call(ctx, "LocalSessions", "getTranscriptPage", p.id, p.before, limit) : await call(ctx, "LocalSessions", "getTranscriptTail", p.id, limit);
    let messages = page?.messages ?? [];
    return { items: toItems(messages), hasMore: page?.hasMore === true, first: messages[0]?.uuid ?? null };
  },
  send: (ctx, p) => {
    // "/rename" and "/rename <title>" do what they do typed on the desktop: the session is named there, by the
    // desktop (its list, its tab, Claude Code and the phone all take it). Sent on as text, Claude Code renamed only
    // its own transcript and the desktop and the phone kept the old name (2026-12-16).
    let rename = /^\/rename(?:\s+([\s\S]*\S))?\s*$/.exec(String(p.text ?? "").trim());
    if (rename && !(Array.isArray(p.images) && p.images.length)) {
      return (rename[1] ? pt(ctx, "renameTo", p.id, rename[1]) : pt(ctx, "autoRename", p.id)).then((title) => ({ renamed: title }));
    }
    // Pictures come as raw bytes (p.blob, one after another, sizes in p.images); the desktop's own call takes base64.
    let offset = 0;
    let images = Array.isArray(p.images) && p.blob
      ? p.images.map((image) => {
          let bytes = p.blob.subarray(offset, offset + Number(image.size));
          offset += Number(image.size);
          return { base64: bytes.toString("base64"), mimeType: String(image.mimeType), filename: image.filename ? String(image.filename) : undefined };
        })
      : undefined;
    return call(ctx, "LocalSessions", "sendMessage", p.id, String(p.text ?? ""), images?.length ? images : undefined);
  },
  interrupt: (ctx, p) => call(ctx, "LocalSessions", "interrupt", p.id),
  rename: (ctx, p) => (p.auto ? pt(ctx, "autoRename", p.id) : pt(ctx, "renameTo", p.id, String(p.title ?? ""))),
  archive: (ctx, p) => call(ctx, "LocalSessions", "archive", p.id),
  mode: (ctx, p) => call(ctx, "LocalSessions", "setPermissionMode", p.id, String(p.mode)),
  model: (ctx, p) => call(ctx, "LocalSessions", "setModel", p.id, String(p.model)),
  effort: (ctx, p) => call(ctx, "LocalSessions", "setEffort", p.id, String(p.effort)),
  mute: (ctx, p) => pt(ctx, "muteSession", p.id, p.muted === true),
  // The session the phone has on screen (renewed while it stays; on: false when it leaves): read, never waiting.
  viewing: (ctx, p) => pt(ctx, "phoneViewing", String(p.id), p.on !== false),
  // A user message's actions, as the desktop shows them under it: fork from it, rewind to it (edit), retry it.
  fork: async (ctx, p) => (await call(ctx, "LocalSessions", "forkSession", p.id, undefined, p.at))?.sessionId ?? null,
  rewind: (ctx, p) => call(ctx, "LocalSessions", "rewindV2", p.id, p.at),
  retry: async (ctx, p) => {
    await call(ctx, "LocalSessions", "rewindV2", p.id, p.at);
    return call(ctx, "LocalSessions", "sendMessage", p.id, String(p.text ?? ""));
  },
  permission: (ctx, p) => call(ctx, "LocalSessions", "respondToToolPermission", p.requestId, String(p.decision)),
  link: (ctx, p) => pt(ctx, "linkPreview", String(p.url ?? "")),
  // The desktop's open tabs (pinned first), as the phone's tab switcher shows them.
  tabs: async (ctx) => {
    let state = await pt(ctx, "getState");
    let tabs = state?.tabs ?? {};
    return [...(tabs.pinned ?? []).map((tab) => ({ ...tab, pinned: true })), ...(tabs.open ?? [])]
      .filter((tab) => tab.kind === "code")
      .map((tab) => ({ id: tab.id, title: tab.title, pinned: tab.pinned === true }));
  },
  focus: (ctx, p) => pt(ctx, "openSession", p.id),
  image: (ctx, p) => {
    let image = images.get(String(p.ref));
    return image ? { meta: { type: image.type }, bytes: Buffer.from(image.data, "base64") } : null;
  },
  update: () => updateInfo(),
  changes: (ctx, p) => changesOf(ctx, p.id),
  patch: async (ctx, p) => (await changesOf(ctx, p.id, String(p.path))).files[0]?.patch ?? "",
  prs: (ctx, p) => prsOf(ctx, p.id),
  autoFix: (ctx, p) => call(ctx, "LocalSessions", "setBoundPrAutoFix", p.id, String(p.repo), Number(p.number), p.enabled === true),
  fixCi: (ctx, p) => pt(ctx, "fixCi", p.id),
  taskOutput: (ctx, p) => call(ctx, "LocalSessions", "getTaskOutput", p.id, String(p.task)),
  stopTask: (ctx, p) => call(ctx, "LocalSessions", "stopTask", p.id, String(p.task)),
  commands: async (ctx) => ((await call(ctx, "LocalSessions", "getSupportedCommands")) ?? []).map((command) => ({ name: command.name, text: command.description ?? "", hint: command.argumentHint ?? "" })),
  history: (ctx) => pt(ctx, "promptHistory"),
  folders: (ctx) => foldersOf(ctx),
  newSession: (ctx, p) => newSession(p),
  usage: async (ctx) => {
    let report = await pt(ctx, "usageReport", 7);
    let today = await pt(ctx, "usage", []);
    return { today: today?.today ?? null, sessions: today?.sessions ?? {}, week: report };
  },
  context: (ctx, p) => call(ctx, "LocalSessions", "getContextUsageSummary", p.id).then((summary) => summary && { used: summary.totalTokens ?? 0, max: summary.maxTokens ?? 0, percent: summary.percentage ?? 0, categories: (summary.categories ?? []).map((category) => ({ name: category.name, tokens: category.tokens ?? 0 })) }),
  compact: (ctx, p) => pt(ctx, "compactNow", p.id),
  search: async (ctx, p) => ((await call(ctx, "LocalSessions", "searchSessions", String(p.q ?? ""))) ?? []).map((hit) => ({ id: hit.sessionId, at: hit.lastActivityAt ?? 0, snippet: hit.snippet ?? "" })),
  keepAwake: (ctx, p) => call(ctx, "LocalSessions", "setManualKeepAwake", p.id, p.on === true),
  screenshot: (ctx) => desktopShot(ctx),
  sendNow: (ctx, p) => call(ctx, "LocalSessions", "promoteQueuedMessage", p.id, String(p.uuid)),
  unqueue: (ctx, p) => call(ctx, "LocalSessions", "cancelQueuedMessage", p.id, String(p.uuid)),
  chats: (ctx) => chatList(ctx),
  chat: (ctx, p) => chatOpen(ctx, p.id),
  "chat.stop": (ctx, p) => chatStop(ctx, p.id),
  files: (ctx, p) => findFiles(ctx, p.id, p.q),
  agents: (ctx, p) => agentsOf(ctx, p.id),
  ptyWrite: (ctx, p) => call(ctx, "LocalSessions", "writeShellPty", String(p.key), String(p.data ?? "")),
  ptyResize: (ctx, p) => call(ctx, "LocalSessions", "resizeShellPty", String(p.key), Number(p.cols) || 80, Number(p.rows) || 24),
  ptyStop: (ctx, p) => call(ctx, "LocalSessions", "stopShellPty", String(p.key)),
  previews: (ctx, p) => launchConfigs(ctx, p.id),
  previewStart: (ctx, p) => previewStart(ctx, p),
  previewStop: (ctx, p) => previewStop(ctx, p),
  previewLog: (ctx, p) => previews.get(`${cwdOf(ctx, p.id)}|${p.name}`)?.log ?? "",
  clipGet: (ctx) => clipGet(ctx),
  clipSet: (ctx, p) => clipSet(ctx, p),
  openEditor: (ctx, p) => openEditor(ctx, p),
  editors: (ctx, p) => call(ctx, "LocalSessions", "getInstalledEditors", cwdOf(ctx, p.id)),
  diffSearch: (ctx, p) => diffSearch(ctx, p),
  schedules: () => readSchedules(),
  scheduleAdd: (ctx, p) => {
    let list = readSchedules();
    let schedule = { id: require("crypto").randomUUID(), sid: String(p.sid), title: String(p.title ?? ""), text: String(p.text), at: Number(p.at), repeat: ["daily", "weekdays"].includes(p.repeat) ? p.repeat : "once" };
    if (!schedule.text.trim() || !(schedule.at > 0)) throw Error("a schedule needs text and a time");
    list.push(schedule);
    writeSchedules(list);
    return schedule;
  },
  scheduleRemove: (ctx, p) => (writeSchedules(readSchedules().filter((schedule) => schedule.id !== p.id)), true),
  alerts: () => readAlerts(),
  alertsSet: (ctx, p) => {
    let alerts = { ...readAlerts(), costToday: Math.max(0, Number(p.costToday) || 0), contextPercent: Math.min(100, Math.max(0, Number(p.contextPercent) || 0)) };
    fs.mkdirSync(path.dirname(ALERTS), { recursive: true });
    fs.writeFileSync(ALERTS, JSON.stringify(alerts, null, 2));
    return alerts;
  },
  dir: (ctx, p) => listDir(ctx, p.id, p.path),
  read: (ctx, p) => readFile(ctx, p.id, p.path),
  where: (ctx, p) => whereFile(ctx, p.id, String(p.path ?? "")),
  upload: (ctx, p) => saveUpload(p),
  sendClip: (ctx, p) => sendClip(ctx, p),
  workflows: (ctx, p) => workflows(ctx, p),
  workflowStop: (ctx, p) => workflowStop(ctx, p),
  metrics: () => { let d = readMetrics(); return { rules: d.rules, series: d.series }; },
  metricsSave: (ctx, p) => metricsSave(p),
  prInbox: (ctx, p) => prInbox(ctx, p),
  prDetail: (ctx, p) => prDetail(p),
  prReady: (ctx, p) => prReady(p),
  repoState: (ctx, p) => repoState(ctx, p),
  gitLog: (ctx, p) => gitLog(ctx, p),
  gitShow: (ctx, p) => gitShow(ctx, p),
  gitFileAt: (ctx, p) => gitFileAt(ctx, p),
  cadMesh: (ctx, p) => cadMesh(ctx, p),
  searchFiltered: (ctx, p) => searchFiltered(ctx, p),
  // The Code models the desktop's picker offers, newest first (the renderer hands them to main on load).
  models: (ctx) => ctx.sessionManager().availableCodeModelIds ?? [],
  artifacts: (ctx) => artifactsList(ctx),
  artifactHtml: async (ctx, p) => clip(String((await call(ctx, "CoworkArtifacts", "getArtifactHtml", String(p.id))) ?? ""), 4000000),
  scheduledTasks: (ctx) => scheduledTasks(ctx),
  scheduledStatus: (ctx, p) => call(ctx, "CCDScheduledTasks", "updateScheduledTaskStatus", String(p.id), p.enabled === true ? "enabled" : "disabled"),
};

// --- A minimal WebSocket server (RFC 6455): text frames of JSON, pings, close. The core checked the pairing.
const sockets = (globalThis.__relaySockets ??= new Set());
function wsFrame(opcode, payload) {
  let length = payload.length;
  let header = length < 126 ? Buffer.from([0x80 | opcode, length]) : length < 65536 ? Buffer.from([0x80 | opcode, 126, length >> 8, length & 255]) : Buffer.concat([Buffer.from([0x80 | opcode, 127, 0, 0, 0, 0]), (() => { let b = Buffer.alloc(4); b.writeUInt32BE(length); return b; })()]);
  return Buffer.concat([header, payload]);
}
exports.upgrade = (request, socket, head, ctx) => {
  let key = request.headers["sec-websocket-key"];
  if (!key || String(request.headers.upgrade).toLowerCase() !== "websocket") {
    socket.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n");
    return;
  }
  let accept = require("crypto").createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.setNoDelay(true);
  socket.setKeepAlive(true, 15000);
  let open = true;
  let ptyKeys = new Set(); // the terminals this phone shows
  startTimers(ctx);
  let send = (value) => {
    if (open) socket.write(wsFrame(1, Buffer.from(JSON.stringify(value))));
  };
  // Bytes travel raw in binary frames: a 4-byte length, that many bytes of JSON header, then the bytes.
  let sendBinary = (header, bytes) => {
    if (!open) return;
    let json = Buffer.from(JSON.stringify(header));
    let length = Buffer.alloc(4);
    length.writeUInt32BE(json.length);
    socket.write(wsFrame(2, Buffer.concat([length, json, bytes])));
  };
  // Live events: Code sessions' transcript items and text deltas, session changes, permission requests.
  teeEvents(ctx);
  let listener = (channel, args) => {
    let event = args[0];
    if (channel === "powertoys:tabs") {
      send({ t: "tabs" });
      return;
    }
    if (channel === "powertoys:mobileUpdate") {
      send({ t: "update" });
      return;
    }
    if (channel.endsWith("_$_LocalSessions_$_onToolPermissionRequest")) {
      send({ t: "permission", request: event });
      return;
    }
    if (!channel.endsWith("_$_LocalSessions_$_onEvent") || !event || typeof event.sessionId !== "string") return;
    let sid = event.sessionId;
    if (typeof event.type === "string" && event.type.startsWith("shell_pty")) {
      if (!ptyKeys.has(sid)) return;
      if (event.type === "shell_pty_data") send({ t: "pty", key: sid, data: event.data });
      else if (event.type === "shell_pty_close") send({ t: "ptyclose", key: sid });
      return;
    }
    if (event.type === "message" && event.message) {
      let message = event.message;
      if (message.type === "stream_event") {
        if (message.parent_tool_use_id) return;
        let inner = message.event ?? {};
        if (inner.type === "content_block_delta" && inner.delta?.type === "text_delta") send({ t: "delta", sid, text: inner.delta.text });
        else if (inner.type === "message_start") send({ t: "start", sid });
        return;
      }
      for (let item of toItems([message])) send({ t: "item", sid, item });
      if (message.type === "result") send({ t: "session", sid });
      return;
    }
    send({ t: "session", sid, type: event.type });
  };
  listeners.add(listener);
  let entry = { socket, send };
  sockets.add(entry);
  let ping = setInterval(() => open && socket.write(wsFrame(9, Buffer.alloc(0))), 20000);
  let close = () => {
    if (!open) return;
    open = false;
    clearInterval(ping);
    listeners.delete(listener);
    sockets.delete(entry);
  };
  socket.on("close", close);
  socket.on("error", close);

  let pending = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
  let fragments = [];
  let fragmentsBinary = false;
  // A request: { id, m, p }, with the bytes of a binary frame as p.blob. An op answers bytes as { meta, bytes }.
  let onRequest = async (request, blob) => {
    let { id, m, p = {} } = request;
    if (blob) p.blob = blob;
    try {
      let result = m === "chat.send" ? await chatSend(ctx, p, send) : m === "ptyStart" ? await ptyStart(ctx, p, (key) => ptyKeys.add(key)) : await (OPS[m] ?? (() => { throw Error(`unknown op ${m}`); }))(ctx, p);
      if (result && Buffer.isBuffer(result.bytes)) sendBinary({ id, ok: true, r: result.meta ?? null }, result.bytes);
      else send({ id, ok: true, r: result ?? null });
    } catch (caught) {
      send({ id, ok: false, e: String(caught.message ?? caught) });
    }
  };
  let onMessage = (text) => {
    let request;
    try {
      request = JSON.parse(text);
    } catch {
      return;
    }
    onRequest(request);
  };
  let onBinary = (data) => {
    let request;
    try {
      let length = data.readUInt32BE(0);
      request = JSON.parse(data.subarray(4, 4 + length).toString("utf8"));
      onRequest(request, data.subarray(4 + length));
    } catch {}
  };
  socket.on("data", (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    for (;;) {
      if (pending.length < 2) return;
      let fin = (pending[0] & 0x80) !== 0;
      let opcode = pending[0] & 0x0f;
      let masked = (pending[1] & 0x80) !== 0;
      let length = pending[1] & 0x7f;
      let at = 2;
      if (length === 126) {
        if (pending.length < 4) return;
        length = pending.readUInt16BE(2);
        at = 4;
      } else if (length === 127) {
        if (pending.length < 10) return;
        length = Number(pending.readBigUInt64BE(2));
        at = 10;
      }
      let mask = null;
      if (masked) {
        if (pending.length < at + 4) return;
        mask = pending.subarray(at, at + 4);
        at += 4;
      }
      if (pending.length < at + length) return;
      let payload = Buffer.from(pending.subarray(at, at + length));
      pending = pending.subarray(at + length);
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      if (opcode === 8) {
        if (open) socket.end(wsFrame(8, Buffer.alloc(0)));
        close();
        return;
      }
      if (opcode === 9) {
        socket.write(wsFrame(10, payload));
        continue;
      }
      if (opcode === 10) continue;
      if (opcode !== 0) fragmentsBinary = opcode === 2;
      fragments.push(payload);
      if (fin) {
        let data = Buffer.concat(fragments);
        fragments = [];
        if (fragmentsBinary) onBinary(data);
        else onMessage(data.toString("utf8"));
      }
    }
  });
  send({ t: "hello", version: 1 });
};

exports.handle = async (request, response, url, ctx) => {
  // Every claude.ai request the phone's WebView makes comes with this header and is proxied as-is.
  if (request.headers["x-relay-proxy"] === "1") {
    await proxyPage(ctx, request, response, url);
    return true;
  }
  let route = url.pathname;
  // Development probe: runs a script in the main process. This computer only (loopback), token required.
  if (route === "/relay/debug-eval" && request.method === "POST") {
    let remote = request.socket.remoteAddress ?? "";
    if (!(remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1")) {
      ctx.json(response, 403, { error: "loopback only" });
      return true;
    }
    let code = (await ctx.readBody(request)).toString("utf8");
    let value;
    try {
      value = await new Function("ctx", "require", "encode", "decode", `return (async () => { ${code} })()`)(ctx, require, encode, decode);
    } catch (caught) {
      value = { error: String(caught.stack || caught) };
    }
    ctx.json(response, 200, { value: encode(value) });
    return true;
  }
  if (route.startsWith("/m/")) return await routeMobile(ctx, request, response, url);
  if (!route.startsWith("/ipc/")) return false;

  if (route === "/ipc/boot" && request.method === "GET") {
    let contents = mainWebContents(ctx);
    teeEvents(ctx);
    // The main view got its preload arguments at creation and they are not readable here; the values the
    // preload made from them are, in the page's main world, so the phone's argv is made back from those.
    let exposed = await contents.executeJavaScript(
      `({ features: window.desktopBootFeatures ?? null, managed: window.desktopManagedConfig ?? null, home: window.desktopHomePath ?? null, startArms: window.desktopStartArms ?? null })`,
    );
    let argv = [`--app-page-origin=${ctx.claudeAiUrl()}`];
    if (exposed.features) argv.push(`--desktop-features=${JSON.stringify(exposed.features)}`);
    if (exposed.managed) argv.push(`--desktop-managed-config=${JSON.stringify({ ...exposed.managed, homePath: exposed.home })}`);
    if (exposed.startArms != null) argv.push(`--desktop-start-arms=${exposed.startArms}`);
    ctx.json(response, 200, {
      argv,
      platform: process.platform,
      versions: process.versions,
      url: contents.getURL(),
      userAgent: contents.getUserAgent(),
      claudeAiUrl: ctx.claudeAiUrl(),
      cookies: await pageCookies(ctx),
      handlers: { view: contents.ipc?._invokeHandlers?.size ?? 0, global: ctx.electron.ipcMain._invokeHandlers?.size ?? 0 },
    });
    return true;
  }
  if (route === "/ipc/preload.js" && request.method === "GET") {
    let source = fs.readFileSync(preloadFile(ctx));
    response.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" });
    response.end(source);
    return true;
  }
  if (route === "/ipc/invoke" && request.method === "POST") {
    let { channel, args } = await body(ctx, request);
    teeEvents(ctx);
    try {
      let value = await invoke(ctx, channel, args);
      ctx.json(response, 200, { ok: true, value: encode(value) });
    } catch (caught) {
      ctx.json(response, 200, { ok: false, error: encode(caught instanceof Error ? caught : Error(String(caught))) });
    }
    return true;
  }
  if (route === "/ipc/send" && request.method === "POST") {
    let { channel, args } = await body(ctx, request);
    let contents = mainWebContents(ctx);
    emitOn(ctx, channel, fakeEvent(ctx, contents), args);
    ctx.json(response, 200, { ok: true });
    return true;
  }
  if (route === "/ipc/sendSync" && request.method === "POST") {
    let { channel, args } = await body(ctx, request);
    let contents = mainWebContents(ctx);
    let event = fakeEvent(ctx, contents);
    emitOn(ctx, channel, event, args);
    ctx.json(response, 200, { value: encode(event.returnValue) });
    return true;
  }
  if (route === "/ipc/events" && request.method === "GET") {
    teeEvents(ctx);
    response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    response.write(`: connected\n\n`);
    let listener = (channel, args) => {
      let data;
      try {
        data = JSON.stringify({ channel, args: encode(args) });
      } catch (caught) {
        ctx.warn(`relay: event ${channel} not serializable: ${caught.message}`);
        return;
      }
      response.write(`data: ${data}\n\n`);
    };
    listeners.add(listener);
    let ping = setInterval(() => response.write(`: ping\n\n`), 20000);
    response.on("close", () => {
      clearInterval(ping);
      listeners.delete(listener);
    });
    return true;
  }
  if (route === "/ipc/cookies" && request.method === "GET") {
    ctx.json(response, 200, { cookies: await pageCookies(ctx) });
    return true;
  }
  return false;
};

exports.ops = OPS;
exports.init = (ctx) => {
  startTimers(ctx);
  // A phone connected before this reload is served by the previous copy of this file for as long as it stays
  // connected (seen 2026-12-21: a fix here did not reach it). Its connection ends; the app reconnects by itself.
  for (let entry of sockets) entry.socket.end();
  // Workflow progress needs the window's messages teed even when no phone is connected.
  try {
    teeEvents(ctx);
  } catch (caught) {
    ctx.warn(`relay: tee: ${caught.message}`);
  }
  installWorkflowListener();
};
exports.chatSend = chatSend;

// ---------------------------------------------------------------------------------------------
// Powertoys: mobile relay. Local change.
//
// A small HTTP server on the LAN that lets the person's own phone app ("Claude Relay") use this
// desktop app's claude.ai session and its desktop-only features. The phone never authenticates to
// Anthropic: every claude.ai call goes out from here through electron.net.fetch, which carries the
// desktop's own cookies, so no mobile device binding is involved.
//
// Direct IP to IP, no tunnel or middle server: the phone reaches this computer on the LAN address, or
// from the internet on the person's own DDNS name (publicHost, a router port-forward of the same port).
// The phone tries the LAN first and switches by itself. TLS with a self-signed certificate whose
// SHA-256 the phone pins (it is in the pairing link), so no certificate authority is involved.
//
// Pairing is app-to-app: a random 256-bit token stored in powertoys/mobile-relay.json. The phone gets
// it from the pairing link `clauderelay://pair?lan=<ip:port>&wan=<host:port>&fp=<sha256>&t=<token>`
// (QR on /pair, served to this computer only). Every other request needs `Authorization: Bearer
// <token>` (constant-time compare); repeated failures from one address are refused for a while.
//
// Routes:
//   GET  /relay/info                     desktop name, version, account/org ids, feature list
//   *    /claude/<path>                  proxied to claude.ai/<path> with the desktop session (streams SSE)
//   GET  /desktop/sessions               the Code sessions of this app run, with state
//   POST /desktop/sessions/<id>/message  { text } sends a message into a Code session
//   GET  /desktop/events                 SSE: Code-session status changes (needs you / working / replies)
//   GET  /desktop/screenshot             PNG of the primary display (?window=1: Claude's window)
//   GET  /desktop/clipboard              { text } ; POST { text } sets it
//   POST /desktop/open                   { url } opens a link on the desktop
//   *    anything else                   offered first to powertoys/mobile-relay-ext.js (hot reloaded)
// ---------------------------------------------------------------------------------------------
const POWERTOYS_RELAY_VERSION = 1;
const POWERTOYS_RELAY_DEFAULT_PORT = 47821;
let POWERTOYS_RELAY_DEFAULT_PUBLIC_HOST = "";
const powertoysHttps = require("node:https");
var powertoysRelayServer = null;
var powertoysRelayTls = null; // { cert, key, fingerprint }
const powertoysRelayFailures = new Map(); // remote address -> [ms of failed attempts]
var powertoysRelayExt = null; // { mtimeMs, module }

function powertoysRelayConfig() {
  let config = powertoysReadJson("mobile-relay.json", null);
  if (!config || typeof config.token !== "string" || config.token.length < 32) {
    config = { enabled: true, port: POWERTOYS_RELAY_DEFAULT_PORT, publicHost: POWERTOYS_RELAY_DEFAULT_PUBLIC_HOST, publicPort: POWERTOYS_RELAY_DEFAULT_PORT, token: powertoysCrypto.randomBytes(32).toString("base64url"), createdAt: Date.now() };
    powertoysWriteJson("mobile-relay.json", config);
  }
  return config;
}

/** The relay's certificate and key (mobile-relay-cert.pem / -key.pem), made once with OpenSSL when missing. */
function powertoysRelayLoadTls() {
  let certFile = powertoysFile("mobile-relay-cert.pem");
  let keyFile = powertoysFile("mobile-relay-key.pem");
  if (!powertoysFs.existsSync(certFile) || !powertoysFs.existsSync(keyFile)) {
    let config = powertoysRelayConfig();
    let openssl = ["openssl", "C:\\Program Files\\Git\\usr\\bin\\openssl.exe", "C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe"].find((candidate) => {
      try {
        require("node:child_process").execFileSync(candidate, ["version"], { stdio: "ignore", windowsHide: true });
        return true;
      } catch {
        return false;
      }
    });
    if (!openssl) {
      throw Error("no OpenSSL found to make the relay's certificate");
    }
    let names = [`DNS:${config.publicHost || "localhost"}`, "DNS:localhost", "IP:127.0.0.1", ...powertoysRelayLanAddresses().map((address) => `IP:${address}`)];
    require("node:child_process").execFileSync(
      openssl,
      ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "3650", "-subj", "/CN=Claude Relay", "-addext", `subjectAltName=${names.join(",")}`, "-keyout", keyFile, "-out", certFile],
      { stdio: "ignore", windowsHide: true },
    );
    powertoysLog(`relay: made a new certificate`);
  }
  let cert = powertoysFs.readFileSync(certFile);
  let key = powertoysFs.readFileSync(keyFile);
  let fingerprint = new powertoysCrypto.X509Certificate(cert).fingerprint256.replace(/:/g, "").toLowerCase();
  return { cert, key, fingerprint };
}

/** The IPv4 addresses of this machine's LAN interfaces, private ranges first. */
function powertoysRelayLanAddresses() {
  let found = [];
  for (let [name, entries] of Object.entries(powertoysOs.networkInterfaces())) {
    for (let entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal && !/vEthernet|WSL|VirtualBox|VMware|Hyper-V/i.test(name)) {
        found.push(entry.address);
      }
    }
  }
  let rank = (address) => (address.startsWith("192.168.") ? 0 : address.startsWith("10.") ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(address) ? 2 : 3);
  return found.sort((left, right) => rank(left) - rank(right));
}

function powertoysRelayPairingLinks() {
  let config = powertoysRelayConfig();
  let wan = config.publicHost ? `&wan=${encodeURIComponent(`${config.publicHost}:${config.publicPort || config.port}`)}` : "";
  return powertoysRelayLanAddresses()
    .slice(0, 1)
    .map((address) => `clauderelay://pair?lan=${encodeURIComponent(`${address}:${config.port}`)}${wan}&fp=${powertoysRelayTls?.fingerprint ?? ""}&t=${config.token}`);
}

// --- Failed pairing attempts: after 10 in 10 minutes an address is refused. Each block is an alert that stays
// (tray entry, mobile-relay-alerts.json) until dismissed; its details offer a temporary override.
const POWERTOYS_RELAY_BLOCK_LIMIT = 10;
const POWERTOYS_RELAY_BLOCK_WINDOW_MS = 10 * 60 * 1000;
const powertoysRelayOverrides = new Map(); // remote address -> ms the override ends
const powertoysRelayAttemptLog = new Map(); // remote address -> [{ at, path, agent }] (last 50)

function powertoysRelayAlerts() {
  let alerts = powertoysReadJson("mobile-relay-alerts.json", []);
  return Array.isArray(alerts) ? alerts : [];
}
function powertoysRelaySaveAlerts(alerts) {
  powertoysWriteJson("mobile-relay-alerts.json", alerts);
  if (typeof refreshTrayContextMenu === "function") {
    refreshTrayContextMenu();
  }
}
function powertoysRelayOverridden(remote) {
  let until = powertoysRelayOverrides.get(remote) ?? 0;
  if (until > Date.now()) {
    return true;
  }
  powertoysRelayOverrides.delete(remote);
  return false;
}

/** True when this address failed the token check 10 times in the last 10 minutes and has no override. */
function powertoysRelayBlocked(remote) {
  if (powertoysRelayOverridden(remote)) {
    return false;
  }
  let cutoff = Date.now() - POWERTOYS_RELAY_BLOCK_WINDOW_MS;
  let recent = (powertoysRelayFailures.get(remote) ?? []).filter((at) => at > cutoff);
  powertoysRelayFailures.set(remote, recent);
  return recent.length >= POWERTOYS_RELAY_BLOCK_LIMIT;
}
function powertoysRelayNoteFailure(remote, request) {
  let attempts = [...(powertoysRelayAttemptLog.get(remote) ?? []), { at: Date.now(), path: String(request.url ?? "").replace(/t=[^&]*/, "t=…").slice(0, 120), agent: String(request.headers["user-agent"] ?? "").slice(0, 120) }].slice(-50);
  powertoysRelayAttemptLog.set(remote, attempts);
  if (powertoysRelayOverridden(remote)) {
    return;
  }
  let wasBlocked = powertoysRelayBlocked(remote);
  powertoysRelayFailures.set(remote, [...(powertoysRelayFailures.get(remote) ?? []), Date.now()]);
  if (!wasBlocked && powertoysRelayBlocked(remote)) {
    powertoysRelayRaiseAlert(remote, attempts);
  }
}

function powertoysRelayRaiseAlert(remote, attempts) {
  let alerts = powertoysRelayAlerts().filter((alert) => alert.address !== remote);
  alerts.push({ id: powertoysNewId(), address: remote, blockedAt: Date.now(), attempts: attempts.slice(-20) });
  powertoysRelaySaveAlerts(alerts);
  powertoysWarn(`relay: blocked ${remote} after ${POWERTOYS_RELAY_BLOCK_LIMIT} failed pairing attempts`);
  try {
    let notification = new electron.Notification({
      title: "Claude Relay: pairing attempts blocked",
      body: `${remote} failed the pairing check ${POWERTOYS_RELAY_BLOCK_LIMIT} times and is blocked. Click for details.`,
      urgency: "critical",
    });
    notification.on("click", () => powertoysRelayShowAlert(remote));
    notification.show();
  } catch (caught) {
    powertoysWarn(`relay: notification failed: ${caught.message}`);
  }
}

/** The details of a block, with a temporary override (the token is still required; only the lockout lifts). */
async function powertoysRelayShowAlert(address) {
  let alert = powertoysRelayAlerts().find((each) => each.address === address);
  if (!alert) {
    return;
  }
  let attempts = (powertoysRelayAttemptLog.get(address) ?? alert.attempts ?? []).slice(-15);
  let lines = attempts.map((attempt) => `${new Date(attempt.at).toLocaleString()}  ${attempt.path}${attempt.agent ? `  (${attempt.agent})` : ""}`);
  let overrideUntil = powertoysRelayOverrides.get(address) ?? 0;
  let { response } = await electron.dialog.showMessageBox({
    type: "warning",
    title: "Claude Relay",
    message: `${address} is blocked`,
    detail:
      `It failed the pairing check ${POWERTOYS_RELAY_BLOCK_LIMIT} times within ${POWERTOYS_RELAY_BLOCK_WINDOW_MS / 60000} minutes (blocked ${new Date(alert.blockedAt).toLocaleString()}).` +
      (overrideUntil > Date.now() ? `\nOverride active until ${new Date(overrideUntil).toLocaleTimeString()}.` : "") +
      `\n\nRecent attempts:\n${lines.join("\n") || "(none recorded in this run)"}` +
      `\n\nAn override lifts the lockout for a while; the pairing token is still required.`,
    buttons: ["Allow for 15 minutes", "Allow for 1 hour", "Keep blocked", "Dismiss alert"],
    defaultId: 2,
    cancelId: 2,
    noLink: true,
  });
  if (response === 0 || response === 1) {
    powertoysRelayOverrides.set(address, Date.now() + (response === 0 ? 15 : 60) * 60 * 1000);
    powertoysRelayFailures.delete(address);
    powertoysLog(`relay: override for ${address} for ${response === 0 ? 15 : 60} minutes`);
    if (typeof refreshTrayContextMenu === "function") {
      refreshTrayContextMenu();
    }
  } else if (response === 3) {
    powertoysRelaySaveAlerts(powertoysRelayAlerts().filter((each) => each.address !== address));
  }
}

/** The tray entries of the alerts, at the top of the Powertoys block until each is dismissed. */
function powertoysRelayAlertMenuItems() {
  let alerts = powertoysRelayAlerts();
  if (alerts.length === 0) {
    return [];
  }
  return [
    { label: `⚠ Claude Relay: ${alerts.length} blocked address${alerts.length === 1 ? "" : "es"}`, enabled: false },
    ...alerts.slice(0, 8).map((alert) => ({
      label: `${alert.address} · blocked ${new Date(alert.blockedAt).toLocaleString()}${powertoysRelayOverridden(alert.address) ? " · override on" : ""}…`,
      click: () => powertoysRelayShowAlert(alert.address).catch((caught) => powertoysWarn(`relay: alert dialog failed: ${caught.message}`)),
    })),
    { type: "separator" },
  ];
}

function powertoysRelayTokenOk(request, config) {
  let header = String(request.headers.authorization ?? "");
  let given = header.startsWith("Bearer ") ? header.slice(7) : new URL(request.url, "http://x").searchParams.get("t") ?? "";
  let left = Buffer.from(given);
  let right = Buffer.from(config.token);
  return left.length === right.length && powertoysCrypto.timingSafeEqual(left, right);
}

function powertoysRelayJson(response, status, value) {
  let body = JSON.stringify(value);
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(body);
}

function powertoysRelayReadBody(request, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let chunks = [];
    let size = 0;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Error("request body too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

/** The account and org of the desktop's claude.ai session, from a Code session or from /api/organizations. */
async function powertoysRelayAccount() {
  let manager = powertoysSessionManager();
  for (let [sessionId] of manager?.sessions ?? []) {
    let account = manager.mcpCoordinator?.recordedSessionAccount?.(sessionId);
    if (account?.accountId && account.orgId) {
      return { accountId: account.accountId, orgId: account.orgId };
    }
  }
  return null;
}

const POWERTOYS_RELAY_DROPPED_REQUEST_HEADERS = new Set(["host", "authorization", "connection", "content-length", "accept-encoding", "cookie", "origin", "referer", "user-agent", "transfer-encoding", "keep-alive", "upgrade"]);
const POWERTOYS_RELAY_DROPPED_RESPONSE_HEADERS = new Set(["content-encoding", "content-length", "transfer-encoding", "connection", "set-cookie", "keep-alive", "alt-svc", "strict-transport-security"]);

/** Proxies /claude/<path> to claude.ai with the desktop's session, streaming the answer (SSE stays live). */
async function powertoysRelayProxy(request, response, path, search) {
  let base = claudeAiUrl().replace(/\/$/, "");
  let target = `${base}/${path}${search}`;
  let headers = {};
  for (let [name, value] of Object.entries(request.headers)) {
    if (!POWERTOYS_RELAY_DROPPED_REQUEST_HEADERS.has(name) && !name.startsWith("x-relay-")) {
      headers[name] = Array.isArray(value) ? value.join(", ") : value;
    }
  }
  headers.origin = base;
  headers.referer = `${base}/`;
  let method = request.method ?? "GET";
  let body = method === "GET" || method === "HEAD" ? undefined : await powertoysRelayReadBody(request);
  let abort = new AbortController();
  response.on("close", () => abort.abort());
  let upstream;
  try {
    upstream = await electron.net.fetch(target, { method, headers, body, signal: abort.signal, redirect: "manual" });
  } catch (caught) {
    powertoysRelayJson(response, 502, { error: `upstream: ${caught.message}` });
    return;
  }
  let outHeaders = { "Cache-Control": "no-store" };
  upstream.headers.forEach((value, name) => {
    if (!POWERTOYS_RELAY_DROPPED_RESPONSE_HEADERS.has(name.toLowerCase())) {
      outHeaders[name] = value;
    }
  });
  response.writeHead(upstream.status, outHeaders);
  if (!upstream.body) {
    response.end();
    return;
  }
  let reader = upstream.body.getReader();
  try {
    for (;;) {
      let { done, value } = await reader.read();
      if (done) {
        break;
      }
      // Flushes each chunk at once, so completion events reach the phone as they arrive.
      response.write(Buffer.from(value));
    }
  } catch (caught) {
    if (!abort.signal.aborted) {
      powertoysWarn(`relay: stream of ${path} broke: ${caught.message}`);
    }
  }
  response.end();
}

function powertoysRelaySessions() {
  let list = [];
  for (let view of powertoysSessionViews.values()) {
    if (view.isArchived) {
      continue;
    }
    list.push({
      sessionId: view.sessionId,
      title: powertoysSessionTitle(view),
      folder: powertoysFolderName(view),
      state: powertoysStateOf(view),
      reason: powertoysWaitReason(view, powertoysStateOf(view)),
      turnRunning: !!view.turnRunning,
      lastActivityAt: view.lastActivityAt ?? 0,
    });
  }
  return list.sort((left, right) => right.lastActivityAt - left.lastActivityAt);
}

/** Hands the request to powertoys/mobile-relay-ext.js when it exports handle() and claims it; reloaded on change. */
/** The hot-reloaded extension module (mobile-relay-ext.js), or null. */
function powertoysRelayLoadExt() {
  let file = powertoysFile("mobile-relay-ext.js");
  let stat;
  try {
    stat = powertoysFs.statSync(file);
  } catch {
    return false;
  }
  if (!powertoysRelayExt || powertoysRelayExt.mtimeMs !== stat.mtimeMs) {
    try {
      delete require.cache[require.resolve(file)];
      powertoysRelayExt = { mtimeMs: stat.mtimeMs, module: require(file) };
      powertoysLog(`relay: loaded mobile-relay-ext.js`);
      // Its own timers (scheduled prompts, usage alerts) start at load, with or without a phone connected.
      powertoysRelayExt.module?.init?.(powertoysRelayExtContext());
    } catch (caught) {
      powertoysWarn(`relay: mobile-relay-ext.js failed to load: ${caught.message}`);
      powertoysRelayExt = { mtimeMs: stat.mtimeMs, module: null };
    }
  }
  return powertoysRelayExt.module;
}

// Loaded (and reloaded on change) once a minute too, so its timers run when no phone has called it.
setInterval(() => {
  try {
    powertoysRelayLoadExt();
  } catch {}
}, 60000);

function powertoysRelayExtContext() {
  return {
    electron,
    claudeAiUrl,
    sessionManager: powertoysSessionManager,
    sessions: powertoysRelaySessions,
    sendToSession: powertoysSendToSession,
    mainWindow: () => mainWindow,
    mainView: () => (typeof mainView === "undefined" ? null : mainView),
    events: powertoysEvents,
    log: powertoysLog,
    warn: powertoysWarn,
    json: powertoysRelayJson,
    readBody: powertoysRelayReadBody,
    proxy: powertoysRelayProxy,
    account: powertoysRelayAccount,
    expectedAccountHeader: EXPECTED_ACCOUNT_HEADER,
    file: powertoysFile,
    readJson: powertoysReadJson,
    writeJson: powertoysWriteJson,
  };
}

async function powertoysRelayTryExt(request, response, url) {
  let handle = powertoysRelayLoadExt()?.handle;
  if (typeof handle !== "function") {
    return false;
  }
  return !!(await handle(request, response, url, powertoysRelayExtContext()));
}

/** A WebSocket upgrade (the phone app's live channel): same pairing check and rate limit as every request. */
function powertoysRelayUpgrade(request, socket, head) {
  let remote = request.socket.remoteAddress ?? "";
  let refuse = (status, text) => {
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  };
  if (powertoysRelayBlocked(remote)) {
    refuse(429, "Too Many Requests");
    return;
  }
  if (!powertoysRelayTokenOk(request, powertoysRelayConfig())) {
    powertoysRelayNoteFailure(remote, request);
    powertoysWarn(`relay: refused an unpaired WebSocket from ${remote}`);
    refuse(401, "Unauthorized");
    return;
  }
  let upgrade = powertoysRelayLoadExt()?.upgrade;
  if (typeof upgrade !== "function") {
    refuse(404, "Not Found");
    return;
  }
  try {
    upgrade(request, socket, head, powertoysRelayExtContext());
  } catch (caught) {
    powertoysWarn(`relay: WebSocket failed: ${caught.message}`);
    socket.destroy();
  }
}

/** What the phone's notification service is told: only what it should notify of (powertoysForPhone, 0349). */
function powertoysRelayEvent(status) {
  let { waiting, permissions } = powertoysForPhone(status.waiting, powertoysPendingPermissions());
  return { status: { ...status, waiting }, sessions: powertoysRelaySessions(), permissions };
}

async function powertoysRelayHandle(request, response) {
  let config = powertoysRelayConfig();
  let url = new URL(request.url ?? "/", "http://relay.local");
  let remote = request.socket.remoteAddress ?? "";
  let local = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";

  if (url.pathname === "/pair" && request.method === "GET") {
    if (!local) {
      powertoysRelayJson(response, 403, { error: "the pairing page is served on this computer only" });
      return;
    }
    let links = powertoysRelayPairingLinks();
    let images = await Promise.all(links.map((link) => powertoysRelayQrDataUrl(link).catch(() => "")));
    let items = links
      .map((link, index) => `<div class="item">${images[index] ? `<img src="${images[index]}">` : ""}<code>${link.replace(/&fp=.*/, "")}</code></div>`)
      .join("");
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    response.end(
      `<!doctype html><meta charset=utf-8><title>Pair Claude Relay</title><style>body{background:#1f1e1d;color:#e8e6df;font:15px system-ui;margin:40px}h1{font-weight:500}.item{display:inline-block;margin:16px;text-align:center}img{background:#fff;padding:12px;border-radius:12px;width:280px;image-rendering:pixelated}code{display:block;margin-top:8px;color:#a8a29e}</style><h1>Scan with the phone's camera to pair Claude Relay</h1>${items || "<p>No LAN address found.</p>"}`,
    );
    return;
  }

  if (powertoysRelayBlocked(remote)) {
    powertoysRelayJson(response, 429, { error: "too many failed attempts" });
    return;
  }
  if (!powertoysRelayTokenOk(request, config)) {
    powertoysRelayNoteFailure(remote, request);
    powertoysWarn(`relay: refused an unpaired request from ${remote}`);
    powertoysRelayJson(response, 401, { error: "not paired" });
    return;
  }

  if (await powertoysRelayTryExt(request, response, url)) {
    return;
  }

  let path = url.pathname;
  if (path.startsWith("/claude/")) {
    await powertoysRelayProxy(request, response, path.slice("/claude/".length), url.search.replace(/([?&])t=[^&]*&?/, "$1").replace(/[?&]$/, ""));
    return;
  }
  if (path === "/relay/info") {
    powertoysRelayJson(response, 200, {
      relayVersion: POWERTOYS_RELAY_VERSION,
      desktop: { hostname: powertoysOs.hostname(), appVersion: electron.app.getVersion(), platform: process.platform },
      claudeAiUrl: claudeAiUrl(),
      account: await powertoysRelayAccount(),
      endpoints: { lan: powertoysRelayLanAddresses().map((address) => `${address}:${config.port}`), wan: config.publicHost ? `${config.publicHost}:${config.publicPort || config.port}` : null },
      features: ["claude-proxy", "permissions", "code-sessions", "session-events", "screenshot", "clipboard", "open-url", "ext"],
    });
    return;
  }
  if (path === "/desktop/permissions" && request.method === "GET") {
    powertoysRelayJson(response, 200, { permissions: powertoysPendingPermissions() });
    return;
  }
  let permissionAnswer = /^\/desktop\/permissions\/([^/]+)$/.exec(path);
  if (permissionAnswer && request.method === "POST") {
    let { decision } = JSON.parse((await powertoysRelayReadBody(request)).toString("utf8") || "{}");
    if (!["once", "always", "deny"].includes(decision)) {
      powertoysRelayJson(response, 400, { error: "decision must be once, always or deny" });
      return;
    }
    let requestId = decodeURIComponent(permissionAnswer[1]);
    if (!powertoysPendingPermissions().some((each) => each.requestId === requestId)) {
      powertoysRelayJson(response, 404, { error: "no such pending request" });
      return;
    }
    powertoysAnswerPermission(requestId, decision);
    powertoysRelayJson(response, 200, { ok: true });
    return;
  }
  if (path === "/desktop/sessions" && request.method === "GET") {
    powertoysRelayJson(response, 200, { sessions: powertoysRelaySessions(), status: powertoysStatusSnapshot });
    return;
  }
  let sessionMessage = /^\/desktop\/sessions\/([^/]+)\/message$/.exec(path);
  if (sessionMessage && request.method === "POST") {
    let { text } = JSON.parse((await powertoysRelayReadBody(request)).toString("utf8") || "{}");
    if (!text || typeof text !== "string") {
      powertoysRelayJson(response, 400, { error: "text is required" });
      return;
    }
    let delivered = await powertoysSendToSession(decodeURIComponent(sessionMessage[1]), text);
    powertoysRelayJson(response, delivered ? 200 : 409, { delivered });
    return;
  }
  if (path === "/desktop/events" && request.method === "GET") {
    response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
    let send = (status) => response.write(`event: status\ndata: ${JSON.stringify(powertoysRelayEvent(status))}\n\n`);
    send(powertoysStatusSnapshot);
    let ping = setInterval(() => response.write(`: ping\n\n`), 25000);
    powertoysEvents.on("status", send);
    // Alerts the relay raises (usage, context): { key, title, text, sessionId? }.
    let sendAlert = (alert) => {
      if (powertoysPhoneNotified()) {
        response.write(`event: alert\ndata: ${JSON.stringify({ alert })}\n\n`);
      } else {
        powertoysPhoneHeldAlerts.set(alert.key, alert);
      }
    };
    powertoysEvents.on("alert", sendAlert);
    response.on("close", () => {
      clearInterval(ping);
      powertoysEvents.off("status", send);
      powertoysEvents.off("alert", sendAlert);
    });
    return;
  }
  if (path === "/desktop/screenshot" && request.method === "GET") {
    let image;
    if (url.searchParams.get("window") === "1" && mainWindow && !mainWindow.isDestroyed()) {
      image = await mainWindow.webContents.capturePage();
    } else {
      let display = electron.screen.getPrimaryDisplay();
      let size = { width: Math.round(display.size.width * display.scaleFactor), height: Math.round(display.size.height * display.scaleFactor) };
      let sources = await electron.desktopCapturer.getSources({ types: ["screen"], thumbnailSize: size });
      image = (sources.find((source) => source.display_id === String(display.id)) ?? sources[0])?.thumbnail;
    }
    if (!image || image.isEmpty()) {
      powertoysRelayJson(response, 500, { error: "no image" });
      return;
    }
    let width = Number(url.searchParams.get("width") || 0);
    if (width > 0 && width < image.getSize().width) {
      image = image.resize({ width, quality: "good" });
    }
    let png = image.toJPEG(80);
    response.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "no-store" });
    response.end(png);
    return;
  }
  if (path === "/desktop/clipboard") {
    if (request.method === "POST") {
      let { text } = JSON.parse((await powertoysRelayReadBody(request)).toString("utf8") || "{}");
      electron.clipboard.writeText(String(text ?? ""));
      powertoysRelayJson(response, 200, { ok: true });
    } else {
      powertoysRelayJson(response, 200, { text: electron.clipboard.readText() });
    }
    return;
  }
  if (path === "/desktop/open" && request.method === "POST") {
    let { url: link } = JSON.parse((await powertoysRelayReadBody(request)).toString("utf8") || "{}");
    if (!/^https?:\/\//.test(String(link ?? ""))) {
      powertoysRelayJson(response, 400, { error: "an http(s) url is required" });
      return;
    }
    await electron.shell.openExternal(link);
    powertoysRelayJson(response, 200, { ok: true });
    return;
  }
  powertoysRelayJson(response, 404, { error: `no route ${request.method} ${path}` });
}

/** A QR code of `text` as a data: URL, drawn by Chromium in an offscreen window (no QR library ships with the app). */
async function powertoysRelayQrDataUrl(text) {
  let qr = powertoysRelayQrMatrix(text);
  let scale = 8;
  let margin = 4;
  let size = (qr.length + margin * 2) * scale;
  let canvas = Buffer.alloc(size * size * 4, 255);
  for (let row = 0; row < qr.length; row++) {
    for (let column = 0; column < qr.length; column++) {
      if (!qr[row][column]) {
        continue;
      }
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          let offset = (((row + margin) * scale + dy) * size + (column + margin) * scale + dx) * 4;
          canvas[offset] = canvas[offset + 1] = canvas[offset + 2] = 0;
        }
      }
    }
  }
  return electron.nativeImage.createFromBitmap(canvas, { width: size, height: size }).toDataURL();
}

// --- A compact QR encoder (byte mode, error correction L, versions 1-10), enough for a pairing link.
function powertoysRelayQrMatrix(text) {
  let data = Buffer.from(text, "utf8");
  // [total codewords, ec codewords per block, blocks in group 1, data cw per block g1, blocks g2, data cw per block g2]
  const TABLE = [null, [26, 7, 1, 19, 0, 0], [44, 10, 1, 34, 0, 0], [70, 15, 1, 55, 0, 0], [100, 20, 1, 80, 0, 0], [134, 26, 1, 108, 0, 0], [172, 18, 2, 68, 0, 0], [196, 20, 2, 78, 0, 0], [242, 24, 2, 97, 0, 0], [292, 30, 2, 116, 0, 0], [346, 18, 2, 68, 2, 69]];
  const ALIGN = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
  let version = 1;
  for (; version <= 10; version++) {
    let [, , b1, d1, b2, d2] = TABLE[version];
    let capacity = b1 * d1 + b2 * d2;
    let lengthBits = version < 10 ? 8 : 16;
    if (4 + lengthBits + data.length * 8 <= capacity * 8) {
      break;
    }
  }
  if (version > 10) {
    throw Error("pairing link too long for the QR encoder");
  }
  let [, ecPerBlock, b1, d1, b2, d2] = TABLE[version];
  let capacity = b1 * d1 + b2 * d2;
  let bits = [];
  let push = (value, count) => {
    for (let index = count - 1; index >= 0; index--) {
      bits.push((value >> index) & 1);
    }
  };
  push(4, 4);
  push(data.length, version < 10 ? 8 : 16);
  for (let byte of data) {
    push(byte, 8);
  }
  push(0, Math.min(4, capacity * 8 - bits.length));
  while (bits.length % 8) {
    bits.push(0);
  }
  let codewords = [];
  for (let index = 0; index < bits.length; index += 8) {
    codewords.push(parseInt(bits.slice(index, index + 8).join(""), 2));
  }
  for (let pad = 0; codewords.length < capacity; pad++) {
    codewords.push(pad % 2 ? 0x11 : 0xec);
  }
  // Galois field and Reed-Solomon.
  let exp = new Array(512);
  let log = new Array(256);
  for (let index = 0, value = 1; index < 255; index++) {
    exp[index] = value;
    log[value] = index;
    value <<= 1;
    if (value & 0x100) {
      value ^= 0x11d;
    }
  }
  for (let index = 255; index < 512; index++) {
    exp[index] = exp[index - 255];
  }
  let multiply = (left, right) => (left && right ? exp[log[left] + log[right]] : 0);
  let generator = [1];
  for (let index = 0; index < ecPerBlock; index++) {
    let next = new Array(generator.length + 1).fill(0);
    for (let position = 0; position < generator.length; position++) {
      next[position] ^= generator[position];
      next[position + 1] ^= multiply(generator[position], exp[index]);
    }
    generator = next;
  }
  let blocks = [];
  let offset = 0;
  for (let index = 0; index < b1 + b2; index++) {
    let length = index < b1 ? d1 : d2;
    let block = codewords.slice(offset, offset + length);
    offset += length;
    let remainder = [...block, ...new Array(ecPerBlock).fill(0)];
    for (let position = 0; position < block.length; position++) {
      let factor = remainder[position];
      if (factor) {
        for (let term = 0; term < generator.length; term++) {
          remainder[position + term] ^= multiply(generator[term], factor);
        }
      }
    }
    blocks.push({ data: block, ec: remainder.slice(block.length) });
  }
  let interleaved = [];
  for (let index = 0; index < Math.max(d1, d2); index++) {
    for (let block of blocks) {
      if (index < block.data.length) {
        interleaved.push(block.data[index]);
      }
    }
  }
  for (let index = 0; index < ecPerBlock; index++) {
    for (let block of blocks) {
      interleaved.push(block.ec[index]);
    }
  }
  // Matrix.
  let size = version * 4 + 17;
  let modules = Array.from({ length: size }, () => new Array(size).fill(null));
  let reserved = Array.from({ length: size }, () => new Array(size).fill(false));
  let set = (row, column, value) => {
    modules[row][column] = value;
    reserved[row][column] = true;
  };
  let finder = (row, column) => {
    for (let dy = -1; dy <= 7; dy++) {
      for (let dx = -1; dx <= 7; dx++) {
        let y = row + dy;
        let x = column + dx;
        if (y < 0 || x < 0 || y >= size || x >= size) {
          continue;
        }
        let inside = dy >= 0 && dy <= 6 && dx >= 0 && dx <= 6;
        let ring = inside && (dy === 0 || dy === 6 || dx === 0 || dx === 6);
        let core = dy >= 2 && dy <= 4 && dx >= 2 && dx <= 4;
        set(y, x, ring || core);
      }
    }
  };
  finder(0, 0);
  finder(0, size - 7);
  finder(size - 7, 0);
  for (let index = 8; index < size - 8; index++) {
    set(6, index, index % 2 === 0);
    set(index, 6, index % 2 === 0);
  }
  let centers = ALIGN[version];
  for (let rowIndex = 0; rowIndex < centers.length; rowIndex++) {
    for (let columnIndex = 0; columnIndex < centers.length; columnIndex++) {
      // Only the three corners that the finder patterns take are skipped (others cross the timing lines).
      let last = centers.length - 1;
      if ((rowIndex === 0 && columnIndex === 0) || (rowIndex === 0 && columnIndex === last) || (rowIndex === last && columnIndex === 0)) {
        continue;
      }
      let row = centers[rowIndex];
      let column = centers[columnIndex];
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          set(row + dy, column + dx, Math.max(Math.abs(dy), Math.abs(dx)) !== 1);
        }
      }
    }
  }
  set(size - 8, 8, true);
  for (let index = 0; index < 9; index++) {
    reserved[8][index] = reserved[index][8] = true;
    reserved[8][size - 1 - Math.min(index, 7)] = true;
    reserved[size - 1 - Math.min(index, 7)][8] = true;
  }
  if (version >= 7) {
    let value = version;
    let remainder = version;
    for (let index = 0; index < 12; index++) {
      remainder = (remainder << 1) ^ ((remainder >> 11) * 0x1f25);
    }
    value = (version << 12) | remainder;
    for (let index = 0; index < 18; index++) {
      let bit = ((value >> index) & 1) === 1;
      let a = Math.floor(index / 3);
      let b = (index % 3) + size - 11;
      set(a, b, bit);
      set(b, a, bit);
    }
  }
  let dataBits = [];
  for (let byte of interleaved) {
    for (let index = 7; index >= 0; index--) {
      dataBits.push((byte >> index) & 1);
    }
  }
  let bitIndex = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) {
      right = 5;
    }
    for (let vertical = 0; vertical < size; vertical++) {
      for (let pair = 0; pair < 2; pair++) {
        let column = right - pair;
        let upward = ((right + 1) & 2) === 0;
        let row = upward ? size - 1 - vertical : vertical;
        if (!reserved[row][column]) {
          modules[row][column] = bitIndex < dataBits.length ? dataBits[bitIndex++] === 1 : false;
        }
      }
    }
  }
  // Mask 0 ((row + column) % 2 == 0) and its format bits for level L.
  for (let row = 0; row < size; row++) {
    for (let column = 0; column < size; column++) {
      if (!reserved[row][column] && (row + column) % 2 === 0) {
        modules[row][column] = !modules[row][column];
      }
    }
  }
  let format = (1 << 3) | 0; // EC level L = 01, mask 000
  let remainder = format;
  for (let index = 0; index < 10; index++) {
    remainder = (remainder << 1) ^ ((remainder >> 9) * 0x537);
  }
  let formatBits = ((format << 10) | remainder) ^ 0x5412;
  for (let index = 0; index < 15; index++) {
    let bit = ((formatBits >> index) & 1) === 1;
    if (index < 6) {
      modules[index][8] = bit;
    } else if (index < 8) {
      modules[index + 1][8] = bit;
    } else {
      modules[size - 15 + index][8] = bit;
    }
    if (index < 8) {
      modules[8][size - index - 1] = bit;
    } else if (index < 9) {
      modules[8][15 - index - 1 + 1] = bit;
    } else {
      modules[8][15 - index - 1] = bit;
    }
  }
  modules[size - 8][8] = true;
  return modules.map((row) => row.map((value) => !!value));
}

function powertoysStartMobileRelay() {
  let config = powertoysRelayConfig();
  if (config.enabled === false || powertoysRelayServer) {
    return;
  }
  try {
    powertoysRelayTls = powertoysRelayLoadTls();
  } catch (caught) {
    powertoysWarn(`relay: not started, no certificate: ${caught.message}`);
    return;
  }
  powertoysRelayServer = powertoysHttps.createServer({ cert: powertoysRelayTls.cert, key: powertoysRelayTls.key }, (request, response) => {
    powertoysRelayHandle(request, response).catch((caught) => {
      powertoysWarn(`relay: ${request.method} ${request.url?.replace(/t=[^&]*/, "t=…")} failed: ${caught.message}`);
      if (!response.headersSent) {
        powertoysRelayJson(response, 500, { error: caught.message });
      } else {
        response.end();
      }
    });
  });
  powertoysRelayServer.on("upgrade", powertoysRelayUpgrade);
  powertoysRelayServer.on("error", (caught) => powertoysWarn(`relay: server error: ${caught.message}`));
  // "::" takes IPv4 and IPv6 alike, so the phone can come in on the global IPv6 address too.
  powertoysRelayServer.listen({ port: config.port, host: "::", ipv6Only: false }, () => {
    powertoysLog(`relay: listening on ${powertoysRelayLanAddresses().join(", ")}:${config.port} and ${config.publicHost}:${config.publicPort || config.port} (pair at https://127.0.0.1:${config.port}/pair)`);
  });
  electron.app.on("will-quit", () => powertoysRelayServer?.close());
}

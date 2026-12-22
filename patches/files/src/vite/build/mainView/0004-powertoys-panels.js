/**
 * Powertoys (local addition): the health check and the panels of 0360-0362 (what sessions load, memory, MCP
 * servers, blocked actions, loose ends, model comparison, timed prompts). `page` is what the page module
 * (0003-powertoys-page.js) hands over: its helpers and getters for its state. Nothing here runs on a timer
 * except one health check after the page has loaded; every panel reads its data when it is opened.
 */
function powertoysPanels(page) {
  let { call, log, flash, element, openPopup, closePopup, askText, placeCentred, holdFocus, ipcError, ago, clock, mainWorld, panes, paneEditor, paneSessionId, activePane, openSession } = page;
  const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

  // --- One window for every panel -----------------------------------------------------------------
  /**
   * load() reads the data, render(body, data, refresh) fills the window; both run again on Refresh. An error is
   * shown in the window.
   */
  function openPanel({ title, width = 820, loading = "Reading…", load, render, buttons = [] }) {
    let panel = element("div", "panel care");
    panel.style.width = `${Math.min(width, innerWidth - 32)}px`;
    let head = element("div", "care-head");
    let body = element("div", "list");
    let heading = element("span", "care-title", title);
    let refresh = async (note) => {
      body.replaceChildren(element("div", "empty", typeof note === "string" ? note : loading));
      try {
        let data = await load();
        if (panel.isConnected) {
          body.replaceChildren();
          render(body, data, refresh);
        }
      } catch (caught) {
        log(`panel "${title}": ${caught.message}`);
        body.replaceChildren(element("div", "empty", ipcError(caught)));
      }
    };
    head.append(heading, ...buttons.map(([label, run]) => actionButton(label, () => run(refresh))), actionButton("Refresh", () => refresh()));
    panel.append(head, body);
    openPopup(panel, {
      onKey(event) {
        if (event.type === "keydown" && event.code === "Escape") {
          closePopup();
          return true;
        }
        return false;
      },
    });
    placeCentred(0.1)(panel);
    refresh();
    return { panel, body, refresh };
  }
  /** A button that is off while its work runs; a failure is shown and logged. */
  function actionButton(label, run) {
    let button = element("button", "action", label);
    button.addEventListener("click", async () => {
      button.disabled = true;
      try {
        await run();
      } catch (caught) {
        log(`"${label}" failed: ${caught.message}`);
        flash(ipcError(caught));
      } finally {
        button.disabled = false;
      }
    });
    return button;
  }
  const section = (body, text) => body.appendChild(element("div", "title", text));
  /** A row: a line, smaller lines under it, and buttons. */
  function row(body, main, details = [], actions = []) {
    let node = element("div", "row");
    let text = element("div", "care-text");
    text.appendChild(element("div", "", main));
    for (let detail of details.filter(Boolean)) {
      text.appendChild(element("div", "dim", detail));
    }
    let buttons = element("div", "care-acts");
    buttons.append(...actions.filter(Boolean).map(([label, run]) => actionButton(label, run)));
    node.append(text, buttons);
    body.appendChild(node);
    return node;
  }
  const openButton = (session, label = "Open session") =>
    session?.sessionId
      ? [label, () => {
          closePopup();
          openSession(session.sessionId);
        }]
      : null;

  // --- Feature health -------------------------------------------------------------------------------
  // Each check looks once for what a feature hooks into. "untested" means the page does not show that part now
  // (no conversation open, the sidebar docked), which says nothing about the feature.
  function healthChecks() {
    let settings = page.settings;
    let pane = activePane();
    let inSession = /^\/epitaxy\/(?:local_|session_)/.test(location.pathname);
    let ok = { state: "ok" };
    let missing = (detail) => ({ state: "missing", detail });
    let untested = (detail) => ({ state: "untested", detail });
    let withPane = (test) => (pane ? test(pane) : untested("no conversation on screen"));
    let show = page.showSidebarButton();
    let titleBar = page.titleBars()[0];
    return [
      ["conversation", "Everything inside a conversation", () => (pane ? ok : inSession ? missing('no [data-testid="epitaxy-virtual-transcript"] on a conversation\'s page') : untested("no conversation on screen"))],
      ["prompt-box", "Prompt box: queue, snippets, prompt history, lists", () => withPane((each) => (paneEditor(each) ? ok : missing('no .ProseMirror[contenteditable="true"] in the conversation')))],
      ["session-id", "Knowing which conversation is on screen", () => withPane((each) => (mainWorld("pane", each.transcript)?.sessionId ? ok : missing("no React component above the transcript has entries and a sessionId")))],
      ["messages", "Outline, prompt jumps, export, message times", () => withPane((each) => (Array.isArray(mainWorld("entries", each.transcript)) ? ok : missing("the transcript component's entries were not readable")))],
      ["scroll", "Jumping to a message", () => withPane((each) => (mainWorld("scrollProbe", each.transcript) ? ok : missing("no React component offers scrollToEntry with a sessionRef")))],
      ["status-bar", "Status bar", () => (settings.statusBar ? withPane((each) => (page.chinRow(each) ? ok : missing('no [data-cds="ChatComposerChin"] [data-size="xs"] under the prompt box'))) : untested("turned off"))],
      ["sidebar-rows", "Tabs, session switcher, project colors", () => (page.tabRows.length ? ok : missing(page.noRowsReason || "no conversation was read from the sidebar"))],
      ["tab-strip", "Tabs in the title bar", () => (!settings.topTabs ? untested("turned off") : page.tabsNode?.isConnected ? ok : missing(page.tabsOutcome || "the strip was not drawn"))],
      ["sidebar-peek", "Auto-hide sidebar", () => (!settings.autoHideSidebar ? untested("turned off") : !show ? untested("the sidebar is docked") : show.getAttribute("aria-expanded") === "true" || mainWorld("peekProbe", show) ? ok : missing('the "Show sidebar" button has no onPointerOver handler'))],
      ["sidebar-settings", "Venice button in the sidebar", () => (!settings.veniceButton ? untested("turned off") : show ? untested("the sidebar is hidden") : page.sidebarGearButton() ? ok : missing("no settings button in the sidebar (the icon buttons found are in main.log)"))],
      ["title-bar-menu", "Title bar buttons in the ⋯ menu, agents button", () => withPane(() => (titleBar ? ok : missing('no .epitaxy-titlebar-end with a button[aria-label="View options"], and no button[data-title-caret]')))],
      ["side-pane", "Agents and background tasks pane", () => (titleBar ? (mainWorld("tasksProbe", titleBar.anchor) ? ok : missing("no store with toggleSidePane above the title bar's buttons")) : untested("no session title bar on screen"))],
    ].map(([id, feature, test]) => {
      try {
        return { id, feature, detail: "", ...test() };
      } catch (caught) {
        return { id, feature, state: "missing", detail: `the check failed: ${caught.message}` };
      }
    });
  }
  const whenIdle = () => new Promise((resolve) => requestIdleCallback(resolve, { timeout: 10000 }));
  /** One look, while the page is idle: { ms, checks }. */
  async function lookOnce() {
    await whenIdle();
    let startedAt = performance.now();
    let checks = healthChecks();
    return { ms: performance.now() - startedAt, checks };
  }
  /** After the page has loaded: a hook counts as missing only when three looks, a minute apart, did not find it. */
  async function checkHealth() {
    let report;
    let found = new Set();
    for (let look = 0; look < 3; look++) {
      await new Promise((resolve) => setTimeout(resolve, 60000));
      report = await lookOnce();
      report.checks.filter((check) => check.state === "ok").forEach((check) => found.add(check.id));
      if (!report.checks.some((check) => check.state === "missing" && !found.has(check.id))) {
        break;
      }
    }
    // One that was found in an earlier look is there: the page was drawing at that moment.
    report.checks = report.checks.map((check) => (check.state === "missing" && found.has(check.id) ? { ...check, state: "ok", detail: "" } : check));
    await call("healthReport", report);
  }
  function openHealth() {
    openPanel({
      title: "Powertoys health",
      load: async () => call("healthReport", await lookOnce()),
      render: (body, health, refresh) => {
        let of = (state) => health.checks.filter((check) => check.state === state);
        let missing = of("missing");
        row(
          body,
          missing.length ? `${plural(missing.length, "feature")} can't find its place on the page` : "Everything that could be checked works",
          [`${of("ok").length} found, ${of("untested").length} not on screen now. The check took ${health.ms.toFixed(1)} ms.`],
          [
            missing.length ? ["Repair in a new session", async () => {
              closePopup();
              await call("repairSession");
            }] : null,
          ],
        );
        for (let [state, mark] of [["missing", "✕"], ["ok", "✓"], ["untested", "–"]]) {
          for (let check of of(state)) {
            row(body, `${mark}  ${check.feature}`, [check.detail]);
          }
        }
      },
    });
  }

  // --- What sessions load ------------------------------------------------------------------------------
  const LOAD_KINDS = { connectors: "Connectors", servers: "MCP servers", plugins: "Plugins", skills: "Skills", upfront: "The app's tools, ready from the start (off: Claude looks them up when needed)", tools: "Claude Code's own tools" };
  function openLoad() {
    let sessionId = paneSessionId(activePane());
    openPanel({
      title: "What sessions load",
      width: 760,
      load: () => call("loadOverview", sessionId),
      render: (body, overview, refresh) => {
        let where = overview.folder === null ? "" : overview.folder || "sessions with no folder";
        row(
          body,
          where ? `New sessions in ${where}` : "New sessions",
          ["Less to load makes every reply cheaper. A change counts for sessions started after it; anything not listed here always loads."],
          [
            overview.sessionTrimmed
              ? ["Load everything in this session", async () => {
                  await call("loadEverything", sessionId);
                  flash("Everything loads from your next message");
                  refresh();
                }]
              : null,
          ],
        );
        for (let [kind, title] of Object.entries(LOAD_KINDS)) {
          let items = overview.items.filter((item) => item.kind === kind);
          if (!items.length) {
            continue;
          }
          section(body, title);
          for (let item of items) {
            let set = (folder, load) => async () => {
              await call("setLoad", kind, item.name, folder, load);
              overview = await call("loadOverview", sessionId);
              let next = overview.items.find((each) => each.kind === kind && each.name === item.name);
              Object.assign(item, next);
              draw();
            };
            let node = row(body, item.name);
            let buttons = node.querySelector(".care-acts");
            let draw = () => {
              buttons.replaceChildren(
                ...(where ? [actionButton(item.everywhere ? "This project ✓" : item.project ? "This project ✓" : "This project ✕", item.everywhere ? async () => flash("It loads everywhere: turn that off first") : set(overview.folder, !item.project))] : []),
                actionButton(item.everywhere ? "Everywhere ✓" : "Everywhere ✕", set(null, !item.everywhere)),
              );
            };
            draw();
          }
        }
      },
    });
  }

  // --- Memory ------------------------------------------------------------------------------------------
  function openMemory() {
    openPanel({
      title: "Memory",
      width: 720,
      loading: "Reading every process…",
      load: () => call("memoryReport"),
      render: (body, report, refresh) => {
        let idle = report.sessions.filter((session) => session.idle);
        let pause = async (sessions) => {
          let paused = await call("pauseSessions", sessions.map((session) => session.sessionId));
          flash(`Paused ${plural(paused.length, "session")}`);
          await refresh();
        };
        if (report.commit) {
          let { used, limit, percent } = report.commit;
          row(
            body,
            `${used.toFixed(1)} of ${limit.toFixed(1)} GB committed (${Math.round(percent)}%)`,
            ["At 100% Windows ends programs without a word. A paused session keeps its conversation; your next message starts it again."],
            [idle.length ? [`Pause ${plural(idle.length, "idle session")}`, () => pause(idle)] : null],
          );
        }
        section(body, "Claude sessions, with everything they started");
        for (let session of report.sessions) {
          row(body, `${session.gb.toFixed(1)} GB  ·  ${session.title}`, [`${session.count} process${session.count === 1 ? "" : "es"}`], [openButton(session), session.idle ? ["Pause", () => pause([session])] : null]);
        }
        section(body, "Programs");
        for (let program of report.programs) {
          row(body, `${program.gb.toFixed(1)} GB  ·  ${program.name}`, [program.count > 1 ? `${program.count} processes` : ""]);
        }
      },
    });
  }

  // --- MCP servers ---------------------------------------------------------------------------------------
  function openMcp() {
    openPanel({
      title: "MCP servers that failed",
      load: () => call("mcpFailures"),
      render: (body, failures, refresh) => {
        if (!failures.length) {
          body.appendChild(element("div", "empty", "Every server of the running sessions is connected."));
        }
        for (let failure of failures) {
          let label = failure.fix === "wsl" ? "Start WSL and reconnect" : "Reconnect";
          row(
            body,
            failure.name,
            [failure.error || (failure.status === "needs-auth" ? "It needs you to sign in" : "It gave no reason"), failure.hint, `In ${failure.sessions.map((session) => session.title || session.sessionId).join(", ")}`],
            [
              [label, async () => {
                let results = await call("mcpReconnect", failure.name);
                let failed = results.filter((result) => result.error);
                await refresh();
                if (failed.length) {
                  body.prepend(element("div", "empty", `${failure.name}: ${plural(results.length - failed.length, "session")} connected, ${failed.length} not: ${failed[0].error}`));
                } else {
                  flash(`${failure.name} is connected`);
                }
              }],
            ],
          );
        }
      },
    });
  }

  // --- Blocked actions --------------------------------------------------------------------------------------
  function openBlocked() {
    let copy = (text, what) => async () => {
      await navigator.clipboard.writeText(text);
      flash(`Copied ${what}`);
    };
    openPanel({
      title: "Blocked actions",
      loading: "Reading the last two days…",
      load: () => call("blocked"),
      render: (body, { steps, files }) => {
        section(body, "Files Windows Application Control blocked");
        if (!files.length) {
          body.appendChild(element("div", "empty", "None."));
        }
        for (let file of files) {
          row(body, file.file, [`Loaded by ${file.process}`, [file.policy && `Policy ${file.policy}`, ago(file.at), file.title].filter(Boolean).join(" · ")], [["Copy path", copy(file.file, "the path")], openButton(file)]);
        }
        section(body, "Steps auto mode or a safety check refused, last 2 days");
        if (!steps.length) {
          body.appendChild(element("div", "empty", "None."));
        }
        for (let step of steps) {
          row(
            body,
            `${step.tool}: ${step.input.replace(/\s+/g, " ").slice(0, 300)}`,
            [`${step.by === "auto mode" ? "Auto mode" : "Safety check"}: ${step.reason || "no reason given"}`, [ago(step.at), step.title].filter(Boolean).join(" · ")],
            [["Copy", copy(step.input, "the step")], openButton(step)],
          );
        }
      },
    });
  }

  // --- Loose ends --------------------------------------------------------------------------------------------
  function openLooseEnds() {
    openPanel({
      title: "Loose ends",
      width: 900,
      loading: "Looking through your projects…",
      load: () => call("looseEnds"),
      render: (body, { changes, unpushed, drafts, errors }) => {
        let empty = () => body.appendChild(element("div", "empty", "None."));
        section(body, "Uncommitted changes");
        changes.length || empty();
        for (let each of changes) {
          row(body, `${each.folder}  ·  ${plural(each.dirty, "file")}`, [[each.branch, each.session.title].filter(Boolean).join(" · ")], [openButton(each.session)]);
        }
        section(body, "Commits not pushed");
        unpushed.length || empty();
        for (let each of unpushed) {
          row(
            body,
            `${each.folder}  ·  ${plural(each.count, "commit")}`,
            [`${each.branches.join(", ")}${each.session.title ? ` · ${each.session.title}` : ""}`, ...each.commits.slice(0, 3).map((commit) => `${commit.hash} ${commit.title}`)],
            [openButton(each.session)],
          );
        }
        section(body, "Draft pull requests");
        drafts.length || empty();
        for (let pr of drafts) {
          row(body, `${pr.repo}#${pr.number}  ·  ${pr.title}`, [[ago(pr.at), pr.session?.title].filter(Boolean).join(" · ")], [["Open PR", () => call("openUrl", pr.url)], openButton(pr.session)]);
        }
        if (errors.length) {
          section(body, "Could not be read");
          errors.forEach((error) => row(body, error));
        }
      },
    });
  }

  // --- Model comparison ----------------------------------------------------------------------------------------
  function openComparisons() {
    openPanel({
      title: "Model comparisons",
      width: 900,
      load: () => call("comparisons"),
      buttons: [["New comparison", () => startComparison()]],
      render: (body, comparisons) => {
        if (!comparisons.length) {
          body.appendChild(element("div", "empty", "None yet. New comparison gives one prompt to two models, each in its own worktree of this project."));
        }
        for (let comparison of comparisons) {
          section(body, `${ago(comparison.at)} · ${comparison.folder}`);
          row(body, comparison.text.replace(/\s+/g, " ").slice(0, 300), [], [["Show side by side", async () => {
            closePopup();
            await call("comparisonOpen", comparison.id);
          }]]);
          for (let run of comparison.runs) {
            let added = run.files.reduce((sum, file) => sum + file.added, 0);
            let removed = run.files.reduce((sum, file) => sum + file.removed, 0);
            let time = run.endedAt ? `${Math.max(1, Math.round((run.endedAt - run.startedAt) / 60000))} min for its first turn` : run.state === "working" ? "still working" : "its first turn has not ended";
            row(
              body,
              `${run.model}  ·  ${plural(run.files.length, "file")} +${added} −${removed}  ·  $${run.cost.toFixed(2)}  ·  ${time}`,
              [run.error, run.files.slice(0, 12).map((file) => `${file.file} +${file.added} −${file.removed}`).join(", ") + (run.files.length > 12 ? `, and ${run.files.length - 12} more` : "")],
              [openButton(run)],
            );
          }
        }
      },
    });
  }
  async function startComparison() {
    let sessionId = paneSessionId(activePane());
    let project = page.tabRows.find((each) => each.kind === "code" && each.id === sessionId)?.project;
    if (!project?.folder) {
      flash("Open a session of the project first");
      return;
    }
    let models = await call("availableModels");
    let picks = [];
    askText({
      title: `One prompt, two models, in ${project.folder}`,
      placeholder: "The prompt both get. Each works in its own worktree from the same commit; both count toward your usage.",
      extra: (panel) => {
        let line = element("div", "care-picks");
        for (let index of [0, 1]) {
          let select = element("select");
          for (let model of models) {
            let option = element("option", "", model);
            option.value = model;
            select.appendChild(option);
          }
          select.selectedIndex = Math.min(index, models.length - 1);
          picks.push(select);
          line.appendChild(select);
        }
        panel.appendChild(line);
      },
      onSave: (text) => {
        if (!text.trim()) {
          flash("Write the prompt first");
          return false;
        }
        flash("Starting both sessions…");
        call("compareModels", project.folder, text, picks.map((select) => select.value)).catch((caught) => {
          log(`model comparison failed: ${caught.message}`);
          flash(ipcError(caught));
        });
      },
    });
  }

  // --- Timed prompts ------------------------------------------------------------------------------------------------
  const timeOf = (item) => {
    if (!(item.sendAt > 0)) {
      return "";
    }
    let day = new Date(item.sendAt).toDateString() === new Date().toDateString() ? "" : `${new Date(item.sendAt).toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" })} `;
    return `sends ${day}${clock(item.sendAt)}${item.onReset ? ", when the 5-hour limit resets" : ""}`;
  };
  /** Asks when; `then(when)` gets "reset", a time as typed, or "" for the next chance. */
  async function askWhen(title, then, canClear) {
    let plan = (await call("statusInfo", null).catch(() => null))?.plan;
    let reset = Date.parse(plan?.fiveHour?.resetsAt ?? "");
    page.listPopup({
      title,
      items: [
        ...(reset > Date.now() ? [{ value: "reset", label: "When the 5-hour limit resets", detail: clock(reset) }] : []),
        ...[["30m", "In 30 minutes"], ["1h", "In 1 hour"], ["3h", "In 3 hours"]].map(([value, label]) => ({ value, label })),
        { value: "08:00", label: "At the next 08:00" },
        { value: "ask", label: "At a time you type…" },
        ...(canClear ? [{ value: "", label: "No time: as soon as the session is free" }] : []),
      ],
      place: placeCentred(0.2),
      onPick: (value) =>
        value === "ask"
          ? askText({ title: "Send at", placeholder: "14:30, 2026-12-24 08:00, 45m or 2h", onSave: (text) => void then(text.trim()) })
          : then(value),
    });
  }
  function queueLater() {
    let pane = activePane();
    let editor = paneEditor(pane);
    let sessionId = paneSessionId(pane);
    let text = editor?.innerText.trim() ?? "";
    if (!sessionId || !text) {
      flash(sessionId ? "Write the prompt in the prompt box first" : "No session here");
      return;
    }
    askWhen("Send this prompt", async (when) => {
      try {
        let { sendAt } = await call("queueAt", sessionId, null, when, text);
        // Only once it is saved, and only what was saved.
        if (editor.isConnected && editor.innerText.trim() === text) {
          editor.focus();
          document.execCommand("selectAll");
          document.execCommand("delete");
        }
        flash(`Queued: ${timeOf({ sendAt, onReset: when === "reset" })}. Claude must be open then.`);
      } catch (caught) {
        flash(ipcError(caught));
      }
    });
  }
  function setQueuedTime(sessionId, item, done) {
    askWhen(
      "Send this queued prompt",
      (when) =>
        call("queueAt", sessionId, item.id, when).then(
          ({ queue }) => done(queue),
          (caught) => flash(ipcError(caught)),
        ),
      item.sendAt > 0,
    );
  }

  const OPEN = { health: openHealth, load: openLoad, memory: openMemory, mcp: openMcp, blocked: openBlocked, looseEnds: openLooseEnds, comparisons: openComparisons };
  return {
    timeOf,
    setQueuedTime,
    open: (name) => OPEN[name]?.(),
    commands: [
      ["Loose ends: uncommitted changes, unpushed commits, draft PRs", openLooseEnds],
      ["MCP servers that failed: why, and reconnect", openMcp],
      ["Blocked actions: auto mode and Application Control", openBlocked],
      ["Memory: what uses it, pause idle sessions", openMemory],
      ["What sessions load: connectors, servers, plugins and skills per project", openLoad],
      ["Send this prompt later: at a time, or when the 5-hour limit resets", queueLater],
      ["Compare two models on one prompt", openComparisons],
      ["Powertoys health: check every feature's place on the page", openHealth],
    ],
    startHealthCheck: () => checkHealth().catch((caught) => log(`health check failed: ${caught.message}`)),
    /** The status row's parts for the app as a whole: [text, tooltip, panel, urgent]. */
    statusParts: (system) => [
      ...(system?.broken ? [[`⚠ ${plural(system.broken, "feature")} broken`, "Powertoys features that lost their place on the page (click for which)", "health", true]] : []),
      ...(system?.blocked ? [[`⛔ ${system.blocked} blocked`, "Actions auto mode or Application Control blocked since you last looked (click for what)", "blocked", true]] : []),
      ...(system?.memory ? [[`mem ${system.memory.used}/${system.memory.limit} GB`, `Windows' committed memory, ${system.memory.percent}% of its limit (click for what uses it)`, "memory", page.settings.memoryWarnPercent > 0 && system.memory.percent >= page.settings.memoryWarnPercent]] : []),
    ],
  };
}

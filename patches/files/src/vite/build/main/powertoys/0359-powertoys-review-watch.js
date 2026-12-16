// ---------------------------------------------------------------------------------------------
// Powertoys: review requests.
//
// Polls GitHub as the work account (reviewWatchAccount, through `gh auth token --user`) for open pull
// requests in reviewWatchOrg that ask that account for a review by name. Each one that was not asked
// at the last poll starts a new Code session (powertoysNewSession, 0352) that reviews the pull request
// and reports only its major issues in the conversation. The session is told never to post anything:
// nothing to GitHub, Slack or any other service. A pull request that leaves the list (reviewed, or the
// request removed) and comes back (review requested again) starts a new review.
// ---------------------------------------------------------------------------------------------
const POWERTOYS_REVIEW_WATCH_FILE = "review-watch.json"; // { requested: { "<owner>/<repo>#<n>": { url, title, sessionId, at } } }
let powertoysReviewWatchTimer = null;
let powertoysReviewWatchBusy = false;

function powertoysGh(args, token) {
  return new Promise((resolve, reject) => {
    require("node:child_process").execFile(
      "gh",
      args,
      { encoding: "utf8", windowsHide: true, timeout: 30000, maxBuffer: 16 * 1024 * 1024, env: token ? { ...process.env, GH_TOKEN: token } : process.env },
      (caught, stdout, stderr) => (caught ? reject(Error(`gh ${args[0]} ${args[1] ?? ""}: ${String(stderr || caught.message).trim()}`)) : resolve(stdout)),
    );
  });
}

/** The open pull requests in the org that ask the account for a review by name (team requests are left out). */
async function powertoysReviewRequests() {
  let account = powertoysSetting("reviewWatchAccount");
  let org = powertoysSetting("reviewWatchOrg");
  let token = (await powertoysGh(["auth", "token", "--user", account])).trim();
  let query = `is:pr is:open archived:false user-review-requested:${account} org:${org}`;
  let output = await powertoysGh(["api", "-X", "GET", "search/issues", "-f", `q=${query}`, "-f", "per_page=100"], token);
  return JSON.parse(output).items.map((item) => {
    let repo = item.repository_url.replace(/^.*\/repos\//, "");
    return { key: `${repo}#${item.number}`, repo, number: item.number, url: item.html_url, title: item.title, author: item.user?.login ?? "" };
  });
}

function powertoysReviewPrompt(pr, cloned) {
  let account = powertoysSetting("reviewWatchAccount");
  return [
    `You were just added as a reviewer on ${pr.url} (${pr.repo}#${pr.number}: "${pr.title}", by ${pr.author}). Review it and report its major issues here, in this conversation.`,
    "",
    "Hard rules:",
    "- Never post, send or change anything outside this computer. No GitHub review, comment, approval, request-changes, label, reaction, assignee or status change; no `gh pr review`, `gh pr comment`, `gh pr edit`, `gh api` with a method other than GET, and no GitHub MCP write tool. No Slack message, draft, reaction or canvas through any Slack tool. No email or any other service. The report stays in this conversation only.",
    "- Never push, and never commit to a branch that exists on GitHub.",
    `- Use GitHub read-only through \`gh\` as ${account}: prefix each call with \`GH_TOKEN=$(gh auth token --user ${account})\` (Bash) or set \`$env:GH_TOKEN = gh auth token --user ${account}\` (PowerShell); the active gh account cannot see this org.`,
    "",
    "How:",
    cloned
      ? `- This folder is a worktree of the repository. Check the pull request out in it with \`git fetch origin pull/${pr.number}/head && git checkout --detach FETCH_HEAD\` (detached: its branch may be checked out in another worktree), so you can read whole files around the changes and follow callers. Don't touch the user's main checkout.`
      : `- There is no local clone of ${pr.repo}. Read it with \`gh pr diff ${pr.number} --repo ${pr.repo}\` and \`gh api\` GETs, or clone it into a new subfolder of this folder if you need whole files.`,
    "- Read the description, the linked ticket if one is named, the full diff and the code each change touches, and the project's CLAUDE.md if there is one.",
    "- Report ONLY major issues: bugs that produce wrong results, data loss or corruption, security holes, races and concurrency faults, broken API or event contracts, wrong money/price/quantity arithmetic, missing or unsafe migrations, state the UI shows before the back end has persisted it, and performance regressions that matter in production.",
    "- Do NOT report nitpicks: style, naming, formatting, comments, small refactors, missing tests (unless they hide a real bug), or speculative edge cases with no concrete way to happen. When in doubt whether it is major, leave it out.",
    "- Check every finding against the code before reporting it; drop what you can't back with a concrete failure.",
    "",
    "Report: one line on what the PR does, then for each major issue: `file:line`, what is wrong, the concrete scenario that breaks (inputs/state -> wrong outcome), and how sure you are. Most serious first. If there are none, say so in one line.",
  ].join("\n");
}

async function powertoysReviewWatchPoll() {
  if (powertoysReviewWatchBusy || !powertoysSetting("reviewWatch")) {
    return;
  }
  powertoysReviewWatchBusy = true;
  try {
    let current = await powertoysReviewRequests();
    let state = powertoysReadJson(POWERTOYS_REVIEW_WATCH_FILE, { requested: {} });
    let requested = {};
    for (let pr of current) {
      if (state.requested?.[pr.key]) {
        requested[pr.key] = state.requested[pr.key];
        continue;
      }
      let base = powertoysSetting("reviewWatchFolder");
      let clone = powertoysPath.join(base, pr.repo.split("/")[1]);
      let cloned = powertoysFs.existsSync(powertoysPath.join(clone, ".git"));
      try {
        let started = await powertoysNewSession({
          folder: cloned ? clone : base,
          text: powertoysReviewPrompt(pr, cloned),
          permissionMode: "auto",
          worktree: cloned,
          title: `Review ${pr.repo.split("/")[1]}#${pr.number}: ${pr.title}`.slice(0, 120),
        });
        powertoysLog(`review requests: ${pr.key} -> session ${started.sessionId} in ${started.cwd}`);
        requested[pr.key] = { url: pr.url, title: pr.title, sessionId: started.sessionId, at: new Date().toISOString() };
      } catch (caught) {
        // Not marked as seen: the next poll tries again.
        powertoysWarn(`review requests: could not start the review of ${pr.key}: ${caught.message}`);
      }
    }
    powertoysWriteJson(POWERTOYS_REVIEW_WATCH_FILE, { requested });
  } catch (caught) {
    powertoysWarn(`review requests: poll failed: ${caught.message}`);
  } finally {
    powertoysReviewWatchBusy = false;
  }
}

function powertoysStartReviewWatch() {
  clearInterval(powertoysReviewWatchTimer);
  let seconds = Math.max(30, Number(powertoysSetting("reviewWatchIntervalSeconds")) || 60);
  powertoysReviewWatchTimer = setInterval(() => powertoysReviewWatchPoll(), seconds * 1000);
  powertoysLog(`review requests: watching ${powertoysSetting("reviewWatchOrg")} for ${powertoysSetting("reviewWatchAccount")} every ${seconds} s${powertoysSetting("reviewWatch") ? "" : " (off in settings)"}`);
  // The first poll waits for the page: a new session needs a start request it has sent (0352).
  setTimeout(() => powertoysReviewWatchPoll(), 20000);
}

// Asks the running Claude Desktop (Powertoys) to do something a page action does, and prints the outcome.
//
// Usage: node scripts/powertoys-command.mjs <command> [--session <local_…>] [--text "<prompt>"] [--profile <name>]
//   addTaskList   give a session the app's task list from its next message (as a tab's menu does)
//   queuePrompt   queue --text for the session: sent now when it is idle, else when its turn ends
//                 (other programs may name the session by its Claude Code id: "cliSessionId" in the request)
//   newSession    a new session in --folder, sent --text, in --mode (default, acceptEdits, plan, auto,
//                 bypassPermissions, dontAsk); answers { sessionId, cliSessionId, cwd }
//   selectedSession  the Code conversation on screen: { sessionId, cliSessionId, cwd, title } or null
//   linkPreview   the preview of a Slack message, GitHub PR or Notion page link (--url)
//   connectAllRemoteControl  connect every unarchived session to Remote Control (woken without a prompt, one at a
//                 time, stopped again), so the Claude app on the phone lists them; progress in
//                 %APPDATA%\Claude\powertoys\remote-control-sweep.json
//   unarchiveRemoteSessions  unarchive on claude.ai the Remote Control sessions the sweep connected
//   autoRename    name the session as /rename with no title does; answers the title, or every attempt's error
//                 (it can take over 20 s: a late answer is still written to command-result.json)
//   markEverythingRead  what the menus' Mark everything as read does: every session read in the sidebar, the
//                 inbox read; answers { sessions, notifications, leftUnread }
//
// The session defaults to this one (CLAUDE_CODE_HOST_SESSION_ID). Main process: main/powertoys/0350-powertoys-restart.js.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
};
const command = args[0];
if (!command || command.startsWith('--')) {
  console.error('Usage: node scripts/powertoys-command.mjs <command> [--session <local_…>] [--profile <name>]');
  process.exit(2);
}
const sessionId = option('session') ?? process.env.CLAUDE_CODE_HOST_SESSION_ID ?? null;
const profile = option('profile');
const dir = path.join(process.env.APPDATA, profile ? `Claude-${profile}` : 'Claude', 'powertoys');
const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const resultFile = path.join(dir, 'command-result.json');
const text = option('text');
const folder = option('folder');
const permissionMode = option('mode');
const url = option('url');
fs.writeFileSync(path.join(dir, 'command-request.json'), JSON.stringify({ id, command, sessionId, ...(text !== undefined ? { text } : {}), ...(folder !== undefined ? { folder } : {}), ...(permissionMode !== undefined ? { permissionMode } : {}), ...(url !== undefined ? { url } : {}) }, null, 2));
for (let waited = 0; waited < 20000; waited += 250) {
  try {
    const result = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
    if (result.id === id) {
      console.log(result.ok ? `${command}: ${JSON.stringify(result.result)}` : `${command} failed: ${result.error}`);
      process.exit(result.ok ? 0 : 1);
    }
  } catch {}
  await new Promise((resolve) => setTimeout(resolve, 250));
}
console.error('No answer within 20 s: is Claude Desktop running (with this build)?');
process.exit(1);

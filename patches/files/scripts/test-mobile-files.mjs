// Tests how the phone's file links are resolved, on the real mobile-relay-ext.js: a name in the session's folder, and a
// bare name of a file the conversation made elsewhere (seen 2026-12-23: "no such file" for a demo page in a temp folder).
// Usage: node --test --test-force-exit scripts/test-mobile-files.mjs (the relay's own timers would keep it running)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const source = fs.readFileSync(new URL('../powertoys-mobile/mobile-relay-ext.js', import.meta.url), 'utf8');
const relay = {};
new Function('require', 'module', 'exports', source)(createRequire(import.meta.url), { exports: relay }, relay);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mobile-files-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const put = (...parts) => {
  const file = path.join(root, ...parts);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'x');
  return file;
};
put('project', 'src', 'App.kt');
const demo = put('temp', 'demo', 'demo.html');
const older = put('temp', 'one', 'notes.md');
const newer = put('temp', 'two', 'notes.md');

const use = (input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'x', input }] } });
const messages = [
  use({ file_path: older }),
  use({ file_path: newer }),
  use({ files: [demo], caption: 'Demo' }),
  use({ file_path: path.join(root, 'temp', 'deleted.html') }),
  { type: 'user', message: { content: 'a plain message' } },
];
const handlers = new Map([['x_$_LocalSessions_$_getTranscriptTail', async () => ({ ok: true, result: { messages }, messages })]]);
const contents = { ipc: { _invokeHandlers: handlers }, isDestroyed: () => false, mainFrame: {}, getURL: () => 'https://claude.ai/' };
const ctx = { sessionManager: () => ({ sessions: new Map([['s1', { cwd: path.join(root, 'project') }]]) }), mainView: () => ({ webContents: contents }), mainWindow: () => ({ webContents: contents }), claudeAiUrl: () => 'https://claude.ai', log() {}, warn() {} };
const where = (name) => relay.ops.where(ctx, { id: 's1', path: name });

test('a file of the session\'s folder stays as it was named', async () => assert.equal(await where('src/App.kt'), 'src/App.kt'));
test('a file the conversation sent from elsewhere is found by its bare name', async () => assert.equal(await where('demo.html'), demo));
test('part of its path finds it too, but only whole names', async () => {
  assert.equal(await where('demo/demo.html'), demo);
  await assert.rejects(where('mo.html'), /mo\.html is not in this session's folder/);
});
test('of two files with that name, the newest one named', async () => assert.equal(await where('notes.md'), newer));
test('a file that is gone is refused with a plain sentence', async () => assert.rejects(where('deleted.html'), /not in this session's folder/));

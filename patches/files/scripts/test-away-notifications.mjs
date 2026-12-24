// Tests who is notified when, on the real source files with their surroundings stubbed: a pop-up on the PC for a session
// that is open but that nobody looks at, and the phone only while nobody is at the PC.
// Usage: node --test scripts/test-away-notifications.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const MAIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'vite', 'build', 'main');
const read = (file) => fs.readFileSync(path.join(MAIN, file), 'utf8').replace(/\r\n/g, '\n');
/** One of the app's own files by its name: every release gives it another number (and folder). */
const appFile = (name) => {
  const found = fs.readdirSync(MAIN, { recursive: true }).filter((file) => path.basename(file).replace(/^\d+-/, '') === name);
  assert.equal(found.length, 1, `${name}: ${found.length} files`);
  return read(found[0]);
};
/** The source from the line starting with `start` up to and including the first `end` line after it. */
function slice(source, start, end) {
  const from = source.indexOf(`\n${start}`);
  assert.notEqual(from, -1, `not found: ${start}`);
  const to = source.indexOf(`\n${end}\n`, from);
  assert.notEqual(to, -1, `no end of: ${start}`);
  return source.slice(from + 1, to + 1 + end.length);
}
const NOTIFY = read('powertoys/0349-powertoys-notify.js');
const SERVICE = appFile('build-permission-description.js');
const between = (source, start, end) => source.slice(source.indexOf(start), source.indexOf(end));

// Any name the sliced code takes from the rest of the app and the test does not set.
const anything = new Proxy(function () {}, {
  get: (target, key) => (key === Symbol.toPrimitive ? () => '' : key === Symbol.iterator ? function* () {} : key === 'then' ? undefined : anything),
  apply: () => anything,
});

/** The PC with one session, local_1, open in Claude's window, which is in front. */
function pc(t, { minutes = 10 } = {}) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const state = { idle: 0, locked: false, open: 'local_1', shown: [], recomputed: 0, alerts: [] };
  const names = {
    electron: { app: { whenReady: () => ({ then: (run) => run() }) } },
    isUserIdleOrScreenLocked: (seconds) => state.locked || state.idle >= seconds,
    isScreenLocked: () => state.locked,
    getSystemIdleSeconds: () => state.idle,
    powertoysSetting: (key) => (key === 'phoneAfterIdleMinutes' ? minutes : undefined),
    powertoysLog: () => {},
    powertoysRecomputeStatus: () => state.recomputed++,
    powertoysEvents: { emit: (name, value) => name === 'alert' && state.alerts.push(value) },
    powertoysPendingPermissions: () => state.permissions ?? [],
    powertoysRelaySessions: () => [],
    powertoysSessionMuted: () => false,
    getNotificationLevel: () => ({ banner: true, badge: true }),
    isNotificationSoundDisabled: () => false,
    sanitizeNotificationText: (text) => text,
    vW: undefined,
  };
  const scope = new Proxy(names, {
    has: (target, key) => key in target || !(key in globalThis),
    get: (target, key) => (key === Symbol.unscopables ? undefined : key in target ? target[key] : anything),
  });
  const code = [
    between(NOTIFY, '// --- Is someone at the PC?', '// --- Per-session mute:'),
    slice(read('powertoys/0358-powertoys-mobile-relay.js'), 'function powertoysRelayEvent', '}'),
    `const service = {${slice(SERVICE, '  showPermissionRequestNotification(', '  }')},${slice(SERVICE, '  async showPermissionRequestNotificationAsync(', '  }')},${slice(SERVICE, '  showAskUserQuestionNotification(request) {', '  }')}};`,
    'return { service, powertoysRelayEvent, powertoysPhoneNotified, powertoysPhoneHeldAlerts };',
  ].join('\n');
  const made = new Function('scope', `with (scope) { return (() => {${code}})(); }`)(scope);
  Object.assign(made.service, {
    isInitialized: true,
    useSwiftNotifications: false,
    blockingRequestIds: new Map(),
    askUserQuestionBySession: new Map(),
    activeAskUserQuestionNotifications: new Map(),
    pendingClickCallbacks: new Map(),
    notifiedElsewhere: () => false,
    addBlockingRequest(id, kind) { this.blockingRequestIds.set(id, kind); },
    isCardInView: (product, sessionId) => state.open === sessionId,
    requestUserAttention: ({ id }) => state.shown.push(id), // the step right after "the person sees it"
    isToldInstead: () => true, // nothing past it matters here
    showElectronQuestionNotification: () => {},
    getGitRepoName: async () => undefined,
    extractProjectName: () => 'project',
  });
  return { state, ...made, wait: (seconds) => t.mock.timers.tick(seconds * 1000) };
}
const ASK = { product: 'ccd', sessionId: 'local_1', requestId: 'r1', toolName: 'Write' };

test('someone at the PC with the session open gets no pop-up', (t) => {
  const { state, service, wait } = pc(t);
  service.showPermissionRequestNotification(ASK);
  wait(20);
  assert.deepEqual(state.shown, []);
});

test('the session is open but nobody has touched the PC: a pop-up at once', (t) => {
  const { state, service } = pc(t);
  state.idle = 45;
  service.showPermissionRequestNotification(ASK);
  assert.deepEqual(state.shown, ['r1']);
});

test('the person leaves, or opens another window, while the request waits: one pop-up', (t) => {
  for (const leave of [(state) => (state.idle = 40), (state) => (state.open = null), (state) => (state.locked = true)]) {
    const { state, service, wait } = pc(t);
    service.showPermissionRequestNotification(ASK);
    wait(10);
    leave(state);
    wait(60);
    assert.deepEqual(state.shown, ['r1']);
    t.mock.timers.reset();
  }
});

test('a request answered meanwhile never pops up', (t) => {
  const { state, service, wait } = pc(t);
  service.showPermissionRequestNotification(ASK);
  service.blockingRequestIds.delete('r1');
  state.idle = 300;
  wait(60);
  assert.deepEqual(state.shown, []);
});

test("a question behaves as a permission request does", (t) => {
  const { state, service, wait } = pc(t);
  service.showAskUserQuestionNotification({ ...ASK, toolName: undefined, questions: [] });
  wait(10);
  assert.deepEqual(state.shown, []);
  state.idle = 40;
  wait(10);
  assert.deepEqual(state.shown, ['r1']);
});

const WAITING = { sessionId: 'local_1', state: 'newReply', reason: 'finished', turnStartedAt: 5 };
const told = ({ powertoysRelayEvent }, waiting = [WAITING]) => {
  const event = powertoysRelayEvent({ waiting, working: [] });
  return [event.status.waiting.map((item) => item.sessionId), event.permissions.map((request) => request.requestId)];
};

test('the phone hears nothing while someone is at the PC, and what still waits once they are gone', (t) => {
  const desk = pc(t);
  desk.state.permissions = [{ requestId: 'r1' }];
  desk.state.idle = 599;
  assert.deepEqual(told(desk), [[], []]);
  desk.state.idle = 600;
  desk.wait(5);
  assert.equal(desk.state.recomputed, 1, 'leaving makes the lists again');
  assert.deepEqual(told(desk), [['local_1'], ['r1']]);
});

test('the phone is notified one minute after the PC is locked', (t) => {
  const desk = pc(t);
  desk.state.locked = true;
  desk.state.idle = 59;
  assert.deepEqual(told(desk), [[], []]);
  desk.state.idle = 60;
  desk.wait(5);
  assert.equal(desk.state.recomputed, 1);
  assert.deepEqual(told(desk), [['local_1'], []]);
});

test('back at the PC: what the phone showed stays until it is dealt with, new ones are not added', (t) => {
  const desk = pc(t);
  desk.state.idle = 900;
  told(desk);
  desk.state.idle = 0;
  desk.state.permissions = [{ requestId: 'r2' }];
  assert.deepEqual(told(desk), [['local_1'], []]);
  assert.deepEqual(told(desk, [{ ...WAITING, turnStartedAt: 9 }]), [[], []], "a later turn's reply is new");
  assert.deepEqual(told(desk), [[], []], 'dealt with once, it is new again');
});

test('an alert held back is sent when the person leaves', (t) => {
  const desk = pc(t);
  assert.equal(desk.powertoysPhoneNotified(), false);
  desk.powertoysPhoneHeldAlerts.set('usage', { key: 'usage' });
  desk.state.idle = 700;
  desk.wait(5);
  assert.deepEqual(desk.state.alerts, [{ key: 'usage' }]);
  assert.equal(desk.powertoysPhoneHeldAlerts.size, 0);
});

test('0 minutes: the phone is always notified', (t) => {
  const desk = pc(t, { minutes: 0 });
  assert.deepEqual(told(desk), [['local_1'], []]);
});

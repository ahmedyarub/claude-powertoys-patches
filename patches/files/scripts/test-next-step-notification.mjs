// Tests the next-step box's buttons on a finished turn's notification, on the real source files with their
// surroundings stubbed: the wrap_up call -> summarizeTurnBox -> powertoysNextStepNotification ->
// showIdleNotification -> the Windows toast XML, and a button press back to the session.
// Usage: node --test scripts/test-next-step-notification.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const BUILD = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'vite', 'build');
const read = (file) => fs.readFileSync(path.join(BUILD, file), 'utf8');
/** One of the app's own files by its name: every release gives it another number (and folder). */
const appFile = (name) => {
  const found = fs.readdirSync(path.join(BUILD, 'main'), { recursive: true }).filter((file) => path.basename(file).replace(/^\d+-/, '') === name);
  assert.equal(found.length, 1, `${name}: ${found.length} files`);
  return read(path.join('main', found[0]));
};
/** The source from the line starting with `start` up to and including the first `end` line after it. */
function slice(source, start, end) {
  const from = source.indexOf(`\n${start}`);
  assert.notEqual(from, -1, `not found: ${start}`);
  const to = source.indexOf(`\n${end}\n`, from);
  assert.notEqual(to, -1, `no end of: ${start}`);
  return source.slice(from + 1, to + 1 + end.length);
}

// A stand-in for whatever a module takes from the others while it loads.
const stand = () => {
  const proxy = new Proxy(function () {}, {
    get: (target, key) => (key === Symbol.toPrimitive ? () => 'stub' : key === Symbol.iterator ? function* () {} : proxy),
    apply: () => proxy,
    construct: () => proxy,
  });
  return proxy;
};

function summarize(input) {
  const main = new Proxy(
    { redactSecrets: (text) => text, redactSecretsDotted: (text) => text, stripCcMemoryTagsPreservingWordBreaks: (text) => text },
    { get: (target, key) => target[key] ?? stand() },
  );
  const module = { exports: {} };
  vm.runInThisContext(`(function (exports, require, module, __filename) {${read('ccd-start-errors-turn-plan.js')}\n})`)(
    module.exports,
    (name) => (name === './main.js' ? main : stand()),
    module,
    'ccd-start-errors-turn-plan.js',
  );
  return module.exports.summarizeTurnBox(input);
}

/** The app around one session: shows its finished-turn notification and gives what was shown and done. */
function app(turnWrapUp, sendResult = { delivered: true }) {
  const seen = { sent: [], opened: [], shown: null, press: null };
  const record = { sessionId: 'local_1', turnWrapUp };
  const manager = {
    sessions: new Map([['local_1', record]]),
    sendMessage: async (sessionId, text) => {
      seen.sent.push([sessionId, text]);
      if (sendResult instanceof Error) throw sendResult;
      return sendResult;
    },
  };
  const names = {
    powertoysSessionManager: () => manager,
    powertoysOpenSession: (sessionId) => seen.opened.push(sessionId),
    powertoysLog: () => {},
    powertoysWarn: () => {},
    powertoysSessionMuted: () => false,
    powertoysPersonLooking: () => true,
    powertoysSetting: () => false,
    getNotificationLevel: () => ({ banner: true }),
    getIdleNotificationTag: (id) => `idle-${id}`,
    getSessionNotificationTag: (id) => `session-${id}`,
    sanitizeNotificationText: (text) => text,
    isNotificationSoundDisabled: () => false,
    logEvent: () => {},
    logger: { debug() {}, warn() {} },
    vW: undefined,
    performance,
  };
  const service = appFile('build-permission-description.js');
  const code = [
    // Its own number constants (their minified names change with every release).
    ...service.match(/^const [\w$]+ = \d+;$/gm),
    slice(read('main/powertoys/0349-powertoys-notify.js'), 'const POWERTOYS_NEXT_STEP_ACTIONS', '};'),
    slice(read('main/powertoys/0349-powertoys-notify.js'), 'function powertoysNextStepNotification', '}'),
    slice(appFile('session-notifications.js'), 'const WINDOWS_TOAST_MAX_BUTTONS', '}'),
    slice(appFile('session-notifications.js'), 'function buildWindowsToastXml', '}'),
    `const service = {${slice(service, '  showIdleNotification(request) {', '  }')}};`,
    'return { powertoysNextStepNotification, buildWindowsToastXml, service };',
  ].join('\n');
  const made = new Function(...Object.keys(names), code)(...Object.values(names));
  Object.assign(made.service, {
    isInitialized: true,
    notifiedElsewhere: () => false,
    isSessionOnScreen: () => false,
    pendingClickCallbacks: new Map(),
    idleNotificationKinds: new Map(),
    messageAlertedAt: new Map(),
    messageDueBy: new Map(),
    turnEndAlertedAt: new Map(),
    idleShowAskedAt: new Map(),
    bumpShowGeneration: () => 1,
    reachabilityProps: () => ({}),
    electronLifecycleLogger: () => () => {},
    backend: { telemetryName: 'electron', show: (options, onInteraction) => Object.assign(seen, { shown: options, press: onInteraction }) },
  });
  made.service.showIdleNotification({
    product: 'ccd',
    sessionId: 'local_1',
    sessionTitle: 'A session',
    kind: 'turn_complete',
    body: 'The usual summary',
    onClick: () => {},
    ...made.powertoysNextStepNotification(record),
  });
  seen.xml = made.buildWindowsToastXml({ id: 't', title: seen.shown.title, body: seen.shown.body, actions: seen.shown.actions?.map(({ text }) => ({ type: 'button', text })) });
  return { seen, record };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

const TWO_REPLIES = {
  ask: 'Write the two pages?',
  actions: [{ label: 'Write the pages' }, { label: 'Not yet' }],
  recap: 'The ticket is read. Nothing was written.',
};

test('a box with a question and two replies: the question and both options are on the notification', () => {
  const { seen } = app(summarize(TWO_REPLIES));
  assert.equal(seen.shown.body, TWO_REPLIES.ask);
  assert.deepEqual(seen.shown.actions.map((action) => action.text), ['Write the pages', 'Not yet']);
  assert.match(seen.xml, /content="Write the pages"/);
  assert.match(seen.xml, /content="Not yet"/);
});

test('a reply button sends its label to the session, and opens nothing', async () => {
  const { seen } = app(summarize(TWO_REPLIES));
  seen.press({ action: 'action', actionType: seen.shown.actions[1].type });
  await settle();
  assert.deepEqual(seen.sent, [['local_1', 'Not yet']]);
  assert.deepEqual(seen.opened, []);
});

test('a button of a box already answered or replaced sends nothing and opens the session', async () => {
  for (const later of [undefined, summarize({ ...TWO_REPLIES, ask: 'Push it?' })]) {
    const { seen, record } = app(summarize(TWO_REPLIES));
    record.turnWrapUp = later;
    seen.press({ action: 'action', actionType: seen.shown.actions[0].type });
    await settle();
    assert.deepEqual(seen.sent, []);
    assert.deepEqual(seen.opened, ['local_1']);
  }
});

test('an answer that is not delivered opens the session', async () => {
  for (const result of [{ delivered: false, reason: 'no' }, Error('gone')]) {
    const { seen } = app(summarize(TWO_REPLIES), result);
    seen.press({ action: 'action', actionType: seen.shown.actions[0].type });
    await settle();
    assert.deepEqual(seen.opened, ['local_1']);
  }
});

test('an app action opens the session instead of sending text', async () => {
  const { seen } = app(summarize({ recap: 'Done.', ask: 'Open the pull request?', actions: [{ action: 'create_pr' }, { label: 'Not now' }] }));
  assert.deepEqual(seen.shown.actions.map((action) => action.text), ['Create PR…', 'Not now']);
  seen.press({ action: 'action', actionType: seen.shown.actions[0].type });
  await settle();
  assert.deepEqual(seen.sent, []);
  assert.deepEqual(seen.opened, ['local_1']);
});

test('a turn that asks nothing keeps the plain notification', () => {
  const { seen } = app(summarize({ recap: 'All done.' }));
  assert.equal(seen.shown.body, 'The usual summary');
  assert.equal(seen.shown.actions, undefined);
});

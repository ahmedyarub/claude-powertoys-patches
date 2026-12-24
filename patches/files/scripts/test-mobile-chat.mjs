// Tests the phone's web chats on the real mobile-relay-ext.js, with claude.ai stubbed the way it answered on
// 2026-12-23: a chat moved to the "new experience" refuses /completion (409 conversation_upgraded), and every chat
// takes ConversationService's PerformAction and streams its reply through StreamTimeline.
// Usage: node --test --test-force-exit scripts/test-mobile-chat.mjs (the relay's own timers would keep it running)
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

// The relay file is CommonJS (the app requires it from its data folder); in this ES-module package it is loaded by hand.
const source = fs.readFileSync(new URL('../powertoys-mobile/mobile-relay-ext.js', import.meta.url), 'utf8');
const relay = {};
new Function('require', 'module', 'exports', source)(createRequire(import.meta.url), { exports: relay }, relay);
const CHAT = 'db41c794-0000-4000-8000-000000000001';
const LEAF = '90a401cb-0000-4000-8000-000000000002';

const frame = (value, flags = 0) => {
  const body = Buffer.from(JSON.stringify(value));
  const head = Buffer.alloc(5);
  head[0] = flags;
  head.writeUInt32BE(body.length, 1);
  return Buffer.concat([head, body]);
};
const update = (value) => frame({ event: { update: value } });
/** A stream of bytes cut at odd places, as a network cuts it. */
const streamed = (frames) => {
  const all = Buffer.concat(frames);
  const pieces = [];
  for (let at = 0; at < all.length; at += 97) pieces.push(new Uint8Array(all.subarray(at, at + 97)));
  return new Response(new ReadableStream({ start(c) { for (const piece of pieces) c.enqueue(piece); c.close(); } }), { status: 200 });
};

/** claude.ai for one chat. `timeline(sent)` gives the frames of each StreamTimeline connection in turn. */
function claude({ timeline, action }) {
  const seen = { uploads: [], actions: [], paths: [], streams: 0 };
  let sent = null;
  const fetch = async (address, init = {}) => {
    const path = new URL(address).pathname;
    seen.paths.push(`${init.method ?? 'GET'} ${path}`);
    if (path.endsWith('/completion')) return Response.json({ type: 'error', error: { message: 'This chat is available in the new Claude experience.' } }, { status: 409 });
    if (path === '/api/org-1/upload') {
      const file = init.body.get('file');
      seen.uploads.push({ name: file.name, type: file.type, text: await file.text() });
      return Response.json({ file_uuid: `file-${seen.uploads.length}`, file_name: file.name });
    }
    if (path.endsWith('/PerformAction')) {
      const body = JSON.parse(init.body);
      seen.actions.push(body);
      if (action) return action();
      sent = body.sendMessage;
      return Response.json({ serverReceivedAtMs: '1798021663750' });
    }
    if (path.endsWith('/StreamTimeline')) return streamed(timeline(sent)[seen.streams++] ?? []);
    if (path.includes('/chat_conversations/')) {
      const messages = [{ uuid: LEAF, sender: 'assistant', content: [{ type: 'text', text: 'before' }] }];
      if (sent) {
        messages.push({ uuid: sent.messageId, parent_message_uuid: LEAF, sender: 'human', content: [{ type: 'text', text: sent.text }], files: [{ file_name: 'red.png' }], attachments: [{ file_name: 'notes.txt' }] });
        messages.push({ uuid: sent.assistantMessageId, parent_message_uuid: sent.messageId, sender: 'assistant', content: [{ type: 'text', text: 'one two' }] });
      }
      return Response.json({ uuid: CHAT, name: 'Chat', current_leaf_message_uuid: messages.at(-1).uuid, chat_messages: messages });
    }
    throw Error(`unexpected request ${path}`);
  };
  const ctx = { claudeAiUrl: () => 'https://claude.ai/', account: async () => ({ orgId: 'org-1' }), electron: { net: { fetch } }, log() {}, warn() {} };
  return { ctx, seen };
}
const running = (leaf) => ({ conversation: { status: 'STATUS_RUNNING', currentLeafMessageId: leaf } });
const idle = (leaf) => ({ conversation: { status: 'STATUS_IDLE', currentLeafMessageId: leaf } });
const block = (sent, text) => ({ displayGroups: [{ id: 'g1', messageId: sent.assistantMessageId }], contentBlocks: [{ id: 'b1', displayGroupId: 'g1', text, textFormat: { style: 'STYLE_MARKDOWN' } }] });
const reply = (sent) => [[
  update(running(LEAF)),
  update(running(sent.messageId)),
  update(block(sent, 'one')),
  frame({ event: { append: { contentBlockId: 'b1', textDelta: ' two' } } }),
  update({ contentBlocks: [{ id: 'b1', displayGroupId: 'g1', text: 'one two', textFormat: {} }] }),
  update(idle(sent.assistantMessageId)),
]];
const send = async (server, input) => {
  const events = [];
  const result = await relay.chatSend(server.ctx, input, (event) => events.push(event));
  return { events, result };
};
const textOf = (events) => events.filter((e) => e.t === 'wdelta').map((e) => e.text).join('');

test('an upgraded chat takes the message and streams the reply once', async () => {
  const server = claude({ timeline: reply });
  const { events } = await send(server, { id: CHAT, parent: LEAF, text: 'hi', timezone: 'UTC' });
  const [action] = server.seen.actions;
  assert.equal(action.header.conversationId, CHAT);
  assert.equal(action.sendMessage.text, 'hi');
  assert.equal(action.sendMessage.parentMessageId, LEAF);
  assert.ok(!server.seen.paths.some((path) => path.endsWith('/completion')), 'the retired call is not used');
  assert.deepEqual(events.map((e) => e.t), ['wstart', 'wdelta', 'wdelta', 'wend']);
  assert.equal(events[0].created, false);
  assert.deepEqual(events[0].message, { id: action.sendMessage.messageId, role: 'user', text: 'hi', at: 1798021663750, files: [] });
  assert.equal(textOf(events), 'one two');
});

test('a new chat has no parent and says it was created', async () => {
  const server = claude({ timeline: reply });
  const { events, result } = await send(server, { text: 'hi' });
  assert.equal('parentMessageId' in server.seen.actions[0].sendMessage, false);
  assert.equal(server.seen.actions[0].header.conversationId, result.id);
  assert.deepEqual([events[0].t, events[0].cid, events[0].created], ['wstart', result.id, true]);
});

test('files go up first, cut from the frame by size, and are attached by id', async () => {
  const server = claude({ timeline: reply });
  const { events } = await send(server, { text: '', files: [{ name: 'red.png', type: 'image/png', size: 3 }, { name: 'notes.txt', type: 'text/plain', size: 5 }], blob: Buffer.from('PNGhello') });
  assert.deepEqual(server.seen.uploads.map((f) => [f.name, f.type, f.text]).sort(), [['notes.txt', 'text/plain', 'hello'], ['red.png', 'image/png', 'PNG']]);
  assert.deepEqual(server.seen.actions[0].sendMessage.attachments.map((a) => a.fileName), ['red.png', 'notes.txt']);
  assert.deepEqual(events[0].message.files, ['red.png', 'notes.txt']);
});

test('a refused message fails with the reason, before anything is shown', async () => {
  const server = claude({ timeline: () => [], action: () => Response.json({ code: 'invalid_argument', message: 'raw', details: [{ debug: { message: 'This chat has ended.' } }] }, { status: 400 }) });
  const events = [];
  await assert.rejects(relay.chatSend(server.ctx, { id: CHAT, parent: LEAF, text: 'hi' }, (e) => events.push(e)), /This chat has ended\./);
  assert.deepEqual(events, []);
});

test('a stream the server closes midway is opened again without repeating text', async () => {
  const server = claude({ timeline: (sent) => [
    [update(running(sent.messageId)), update(block(sent, 'one')), frame({ metadata: { 'Stream-Close-Reason': ['cadence'] } }, 2)],
    [update({ replaceAllState: true, ...running(sent.assistantMessageId), ...block(sent, 'one two') }), update(idle(sent.assistantMessageId))],
  ] });
  const { events } = await send(server, { id: CHAT, parent: LEAF, text: 'hi' });
  assert.equal(server.seen.streams, 2);
  assert.equal(textOf(events), 'one two');
  assert.equal(events.filter((e) => e.t === 'wstart').length, 1);
  assert.equal(events.at(-1).t, 'wend');
});

test('a turn that ends without a reply says why and ends', async () => {
  const server = claude({ timeline: (sent) => [[update(running(sent.messageId)), update({ conversation: { status: 'STATUS_ERROR', currentLeafMessageId: sent.messageId, statusTitle: 'Usage limit reached' } })]] });
  const { events } = await send(server, { id: CHAT, parent: LEAF, text: 'hi' });
  assert.deepEqual(events.map((e) => e.t), ['wstart', 'werror']);
  assert.equal(events[1].error, 'Usage limit reached');
});

test('an opened chat names the files of a message', async () => {
  const server = claude({ timeline: reply });
  await send(server, { id: CHAT, parent: LEAF, text: 'hi' });
  const doc = await relay.ops.chat(server.ctx, { id: CHAT });
  assert.deepEqual(doc.messages[1].files, ['red.png', 'notes.txt']);
});

test('a failed claude.ai request carries its reason, not only the status', async () => {
  const ctx = { claudeAiUrl: () => 'https://claude.ai', account: async () => ({ orgId: 'org-1' }), electron: { net: { fetch: async () => Response.json({ error: { message: 'Not for this account.' } }, { status: 403 }) } } };
  await assert.rejects(relay.ops.chats(ctx), /HTTP 403.*Not for this account\./);
});

test('stopping asks claude.ai to stop the chat\'s reply', async () => {
  const server = claude({ timeline: reply });
  await relay.ops['chat.stop'](server.ctx, { id: CHAT });
  assert.equal(server.seen.actions.length, 1);
  assert.equal(server.seen.actions[0].header.conversationId, CHAT);
  assert.deepEqual(server.seen.actions[0].stopGeneration, { intent: 1 });
});

test('a stop claude.ai refuses says why', async () => {
  const server = claude({ timeline: reply, action: () => Response.json({ code: 'internal', message: 'Try again.' }, { status: 500 }) });
  await assert.rejects(relay.ops['chat.stop'](server.ctx, { id: CHAT }), /Not stopped: HTTP 500, Try again\./);
});

test('a reply stopped before its first word ends the turn', async () => {
  const server = claude({ timeline: (sent) => [[update(running(sent.messageId)), update(running(sent.assistantMessageId)), update(idle(sent.assistantMessageId))]] });
  const { events } = await send(server, { id: CHAT, parent: LEAF, text: 'hi' });
  assert.deepEqual(events.map((e) => e.t), ['wstart', 'wend']);
});

// The assistant (src/assistant.ts, src/assistanttools.ts): a stand-in Claude asks for things over the
// real API shape; the real server, controller and a fake Live answer. What matters most: nothing changes
// before Yes, nothing changes while Live plays, and the key stays on this Mac.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { WebSocket } from 'ws';
import { Assistant, type AssistantView } from '../src/assistant.ts';
import { assistantTools } from '../src/assistanttools.ts';
import { prepSong } from '../src/prepsongs.ts';
import { restoreOpenSet, rewriteOpenSet } from '../src/arrange.ts';
import { readArrangement } from '../src/alsedit.ts';
import { onThisMac, startServer } from '../src/server.ts';
import { FakeLive, demoSet } from './fakeLive.ts';
import { drive, finishedSunday, referenceSet, songs } from './multitracks-fixtures.ts';
// @ts-ignore: plain JavaScript, shared with scripts/ui-check.mjs
import { CLAUDE_TEST_KEY, startFakeClaude } from './fake-claude.mjs';

const until = async (what: string, fn: () => unknown, ms = 5000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

async function setup(over: { key?: string | null; root?: string } = {}) {
  const live = demoSet();
  live.cues = live.cues.map((c) => (c.name === '*First' ? { ...c, name: '*First (G)' } : c));
  const fake = new FakeLive(live);
  const livePort = await fake.start();
  const claude = await startFakeClaude();
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ablecon-ask-'));
  if (over.root) await writeFile(path.join(dir, 'songprep.json'), JSON.stringify({ root: over.root, reference: 'Songs/Reference/Artist/Reference-Album-E-74.00bpm/Reference-E-4:4-74.als' }));
  const server = await startServer({
    port: 0, host: '127.0.0.1', livePort, setlistPath: path.join(dir, 'setlist.json'), publicDir: dir, log: () => {},
    shepherdKey: null, claudeUrl: claude.url, claudeKey: over.key === undefined ? CLAUDE_TEST_KEY : over.key,
  });
  const c = server.controller;
  c.scanSettleMs = 5;
  await until('the set', () => c.songs.length === 2);
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
  let view: AssistantView | null = null;
  const seen: string[] = [];
  const failed: string[] = [];
  ws.on('message', (d) => {
    const m = JSON.parse(String(d));
    seen.push(String(d));
    if (m.type === 'assistant') view = m.view;
    if (m.type === 'result' && !m.ok) failed.push(m.error);
  });
  await new Promise((r) => ws.once('open', r));
  const send = (action: string, extra = {}) => ws.send(JSON.stringify({ action, ...extra }));
  send('assistantWatch');
  await until('the view', () => view);
  const asked = () => view!.items.find((i) => i.state === 'asking');
  return {
    fake, claude, server, c, dir, send, seen, failed, view: () => view!, asked,
    say: (text: string) => send('assistantSend', { text }),
    waitAsked: async () => { await until('the question', asked); return asked()!; },
    waitDone: () => until('the answer', () => view!.items.length && !view!.busy, 20_000),
    results: () => claude.requests.at(-1).messages.at(-1).content as Array<{ content: string; is_error: boolean }>,
    id: (name: string) => c.songs.find((s) => s.name === name)!.id,
    done: async () => { ws.terminate(); await server.close(); fake.close(); await claude.close(); },
  };
}

test('it answers from the open set, and sends the chat back to Claude exactly as it was', async () => {
  const t = await setup();
  try {
    t.claude.replies.push({ tools: [['get_set', {}]] }, { text: 'Two songs: First and Second.' }, { text: 'You are welcome.' });
    t.say("What's in this set?");
    await until('the reply', () => t.view().items.some((i) => i.who === 'claude' && i.text === 'Two songs: First and Second.') && !t.view().busy);
    const set = JSON.parse(t.results()[0].content);
    assert.deepEqual(set.songs.map((s: { name: string; key: string }) => [s.name, s.key]), [['First', 'G'], ['Second', null]]);
    assert.deepEqual(set.songs[0].sections, [{ index: 0, name: 'Verse' }, { index: 1, name: 'Chorus' }]);
    t.say('Thanks');
    await until('the second reply', () => t.view().items.at(-1)?.text === 'You are welcome.' && !t.view().busy);
    const [a, b, c] = t.claude.requests;
    assert.equal(a.model, 'claude-opus-5-6');
    assert.deepEqual(b.messages.slice(0, a.messages.length), a.messages);
    assert.deepEqual(c.messages.slice(0, b.messages.length), b.messages);
    assert.equal(b.messages[1].content[0].signature, 'sig1', 'thinking goes back unchanged');
    assert.deepEqual([a.system, a.tools], [c.system, c.tools]);
  } finally { await t.done(); }
});

test('a key change waits for Yes, then moves the stems and the marker; No changes nothing', async () => {
  const t = await setup();
  try {
    const change = { tools: [['change_key', { song: t.id('First'), key: 'A' }]] };
    t.claude.replies.push(change, { text: 'OK, left alone.' });
    t.say('Put First in A');
    const q = await t.waitAsked();
    assert.equal(q.text, 'Change "First" from G to A');
    assert.match(q.detail!, /up 2 semitones/);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(t.fake.set.tracks[1].clips[0].pitch, 0, 'nothing before the answer');
    t.send('assistantAnswer', { question: q.id! + 1, yes: true });
    await until('the wrong answer refused', () => t.failed.length === 1);
    assert.ok(t.asked(), 'a Yes to another question is not a Yes to this one');
    t.send('assistantAnswer', { question: q.id, yes: false });
    await t.waitDone();
    assert.equal(t.fake.set.tracks[1].clips[0].pitch, 0);
    assert.match(t.results()[0].content, /pressed No/);

    t.claude.replies.push(change, { text: 'Done.' });
    t.say('Do it after all');
    t.send('assistantAnswer', { question: (await t.waitAsked()).id, yes: true });
    await t.waitDone();
    assert.equal(t.fake.set.tracks[1].clips[0].pitch, 2);
    assert.equal(t.fake.set.tracks[1].clips[1].pitch, 0, 'the other song is left alone');
    assert.ok(t.fake.set.cues.some((x) => x.name === '*First (A)'));
    assert.equal(t.view().items.findLast((i) => i.who === 'change')!.state, 'done');
  } finally { await t.done(); }
});

test('nothing is proposed while Live plays, and a Yes pressed after Live started does nothing', async () => {
  const t = await setup();
  try {
    let removed = 0;
    t.c.changeSet = async () => { removed++; throw new Error('should not run'); };
    const change = { tools: [['change_song', { song: t.id('Second'), what: 'remove' }]] };
    t.claude.replies.push(change, { text: 'Stop Live first.' });
    t.say('Take Second out');
    const q = await t.waitAsked();
    assert.match(q.detail!, /Save the set in Live first/);
    await t.c.play();
    await until('playing', () => t.c.position.playing);
    t.send('assistantAnswer', { question: q.id, yes: true });
    await t.waitDone();
    assert.match(t.results()[0].content, /Live is playing/);
    t.claude.replies.push(change, { text: 'Still playing.' });
    t.say('Now?');
    await until('the refusal', () => t.claude.requests.length === 4 && !t.view().busy);
    assert.match(t.results()[0].content, /Live is playing/);
    assert.ok(!t.asked());
    assert.equal(removed, 0);
  } finally { await t.done(); }
});

test('if the set changed while the question was up, the Yes does nothing', async () => {
  const t = await setup();
  try {
    t.claude.replies.push({ tools: [['change_key', { song: t.id('First'), key: 'A' }]] }, { text: 'The key had changed.' });
    t.say('First in A');
    const q = await t.waitAsked();
    await t.c.setKey(t.id('First'), 1);
    await t.c.applyKeyNow(t.id('First'));
    t.send('assistantAnswer', { question: q.id, yes: true });
    await t.waitDone();
    assert.match(t.results()[0].content, /changed while the question was on screen/);
    assert.equal(t.fake.set.tracks[1].clips[0].pitch, 1);
  } finally { await t.done(); }
});

test('a change to the saved set goes through Session Builder, and waits until Live has it open again', async () => {
  const t = await setup();
  try {
    const did: unknown[] = [];
    (t.c as unknown as { openSet: unknown }).openSet = async () => ({ cues: [], tracks: [] });
    t.c.changeSet = (async (_o: unknown, _s: unknown, change: unknown) => {
      did.push(change);
      setTimeout(() => void t.c.refresh(), 150);
      return { file: '/x.als', backup: '/Backup/x.als' };
    }) as never;
    t.claude.replies.push({ tools: [['change_song', { song: t.id('Second'), what: 'remove' }]] }, { text: 'Taken out.' });
    t.say('Take Second out');
    t.send('assistantAnswer', { question: (await t.waitAsked()).id, yes: true });
    await t.waitDone();
    assert.deepEqual(did, [{ do: 'remove', song: 1 }]);
    assert.match(t.results()[0].content, /Live has opened the changed set/);
    assert.equal(t.c.snapshot().removedSongs[0].name, 'Second', 'remembered, so it can be put back');
  } finally { await t.done(); }
});

test('Stop: a change waiting for an answer is not made, an answer coming in ends, and the chat still works', async () => {
  const t = await setup();
  try {
    t.claude.replies.push({ tools: [['change_key', { song: t.id('First'), key: 'A' }], ['get_set', {}]] });
    t.say('First in A');
    await t.waitAsked();
    t.send('assistantStop');
    await t.waitDone();
    assert.equal(t.fake.set.tracks[1].clips[0].pitch, 0);
    t.claude.replies.push({ text: 'A long answer that', hang: true });
    t.say('Tell me more');
    await until('the start of it', () => t.view().items.at(-1)?.text === 'A long answer that');
    t.send('assistantStop');
    await t.waitDone();
    t.claude.replies.push({ text: 'Fine.' });
    t.say('And now?');
    await until('the reply', () => t.view().items.at(-1)?.text === 'Fine.');
    assert.ok(!t.view().items.some((i) => i.who === 'error'), 'the stand-in refuses a chat with an unanswered tool');
  } finally { await t.done(); }
});

test('a reply that was declined or cut off runs none of its tools', async () => {
  const t = await setup();
  try {
    for (const stop of ['refusal', 'max_tokens', 'schema_enforcement_failed']) {
      t.claude.replies.push({ tools: [['change_key', { song: t.id('First'), key: 'A' }]], stop });
      const before = t.view().items.length;
      t.say('First in A');
      await until(stop, () => t.view().items.length === before + 2 && !t.view().busy);
      assert.equal(t.view().items.at(-1)!.who, 'error');
      assert.ok(!t.asked());
    }
    t.claude.replies.push({ status: 400, error: 'Your credit balance is too low' });
    t.say('Hello');
    await until('the account message', () => /credit balance is too low/.test(t.view().items.at(-1)!.text));
  } finally { await t.done(); }
});

test('when another model takes over part-way, what the first one began is neither run nor sent back', async () => {
  const t = await setup();
  try {
    const fallback = { type: 'fallback', from: { model: 'a' }, to: { model: 'b' }, trigger: { type: 'refusal', category: null } };
    t.claude.replies.push({ blocks: [{ type: 'tool_use', id: 'old1', name: 'set_key', input: {} }, fallback, { type: 'text', text: 'Which song?' }] });
    t.say('change a key');
    await t.waitDone();
    t.claude.replies.push({ text: 'Fine.' });
    t.say('never mind');
    await until('the second answer', () => t.view().items.some((i) => i.text === 'Fine.'));
    await t.waitDone();
    assert.ok(!t.view().items.some((i) => i.who === 'error'), 'the chat goes on');
    assert.ok(!JSON.stringify(t.claude.requests.at(-1).messages).includes('old1'));
  } finally { await t.done(); }
});

test('Stop pressed just after Yes: the change is not made', async () => {
  const claude = await startFakeClaude();
  let ran = 0;
  let asked = 0;
  claude.replies.push({ tools: [['x', {}]] });
  const a = new Assistant({
    keyFile: path.join(await mkdtemp(path.join(os.tmpdir(), 'ablecon-stop-')), 'c.json'), envKey: CLAUDE_TEST_KEY, baseUrl: claude.url, onChange: () => {},
    tools: () => [{
      name: 'x', description: 'x', label: 'x', input_schema: { type: 'object', properties: {}, required: [], additionalProperties: false },
      propose: async () => { if (asked++) await new Promise((r) => setTimeout(r, 150)); return { title: 't', detail: 'd', run: async () => { ran++; return 'ok'; } }; },
    }],
  });
  try {
    await a.start();
    const talk = a.send('go');
    await until('the question', () => a.view().items.some((i) => i.state === 'asking'));
    a.answer(a.view().items.at(-1)!.id!, true);
    await new Promise((r) => setTimeout(r, 30));
    a.stop();
    await talk;
    assert.equal(ran, 0);
  } finally { await claude.close(); }
});

test('the key is checked, kept in a file only this user can read, and never sent to a page', async () => {
  const t = await setup({ key: null });
  try {
    const file = path.join(t.dir, 'claude.json');
    assert.equal(t.view().configured, false);
    t.say('Hello');
    await until('asked for a key', () => t.failed.some((f) => /Add a Claude key/.test(f)));
    t.send('assistantKey', { apiKey: 'sk-ant-wrong' });
    await until('refused', () => t.failed.some((f) => /didn't accept the key/.test(f)));
    assert.ok(!existsSync(file));
    t.send('assistantKey', { apiKey: CLAUDE_TEST_KEY });
    await until('saved', () => t.view().configured);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).apiKey, CLAUDE_TEST_KEY);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal(t.view().keyHint, 'sk-ant-…1234');
    const state = await (await fetch(`http://127.0.0.1:${t.server.port}/api/state`)).text();
    assert.ok(!t.seen.concat(state).some((m) => m.includes(CLAUDE_TEST_KEY)));
    t.send('assistantKey', { apiKey: null });
    await until('forgotten', () => !t.view().configured);
    assert.ok(!(await readFile(file, 'utf8')).includes('sk-ant'));
  } finally { await t.done(); }
});

test('only pages on this Mac get the assistant: not phones, and not other web sites', async () => {
  const req = (remoteAddress: string, host: string, origin?: string) => onThisMac({ socket: { remoteAddress }, headers: { host, origin } } as never);
  assert.ok(req('127.0.0.1', '127.0.0.1:8420', 'http://127.0.0.1:8420'));
  assert.ok(req('::ffff:127.0.0.1', 'localhost:8420', 'http://localhost:8420'));
  assert.ok(!req('192.168.1.20', '192.168.1.5:8420', 'http://192.168.1.5:8420'), 'a phone');
  assert.ok(!req('127.0.0.1', '127.0.0.1:8420', 'https://somewhere.example'), 'another site open in this Mac\'s browser');
  assert.ok(!req('127.0.0.1', 'somewhere.example:8420', 'http://somewhere.example:8420'), 'a name pointed at this Mac');
  const t = await setup();
  try {
    const other = new WebSocket(`ws://127.0.0.1:${t.server.port}/ws`, { origin: 'https://somewhere.example' });
    // Since 1.25.1 another site isn't let in at all (it could play and stop Live), so it gets nothing here.
    assert.match(await new Promise<string>((r) => { other.once('error', (e) => r(e.message)); other.once('open', () => r('let in')); }), /401|403/);
    assert.equal(t.claude.requests.length, 0);
    assert.ok(t.view().configured);
    other.terminate();
  } finally { await t.done(); }
});

test('on the MultiTracks drive: it preps a new song and builds the Sunday from the pasted email, each after Yes', async () => {
  const d = await drive({ 'Slow-Album-G-72.00bpm': songs['Slow-Album-G-72.00bpm'] });
  await finishedSunday(d.root);
  await writeFile(path.join(d.root, 'Sessions & Temps', 'Hope Multitracks Temp.als'), gzipSync(referenceSet(d.refDir, path.join(d.root, 'Click and Guide Samples'))));
  const t = await setup({ root: d.root });
  try {
    const dir = d.dirs['Slow-Album-G-72.00bpm'];
    t.claude.replies.push({ tools: [['list_new_songs', {}]] }, { tools: [['preview_prep', { dir }]] }, { tools: [['prep_song', { dir, name: 'Slow-G-4:4-72.als' }]] }, { text: 'Prepped.' });
    t.say('Prep the new song');
    await until('the question', t.asked, 20_000);
    assert.equal(t.asked()!.text, 'Prep "Slow"');
    assert.ok(!existsSync(path.join(dir, 'Slow-G-4:4-72.als')));
    t.send('assistantAnswer', { question: t.asked()!.id, yes: true });
    await t.waitDone();
    assert.ok(existsSync(path.join(dir, 'Slow-G-4:4-72.als')));

    t.claude.replies.push({ tools: [['read_set_email', {}]] }, { text: 'Paste the email.' });
    t.say('Build Sunday');
    await until('no email yet', () => t.view().items.at(-1)?.text === 'Paste the email.' && !t.view().busy);
    assert.match(t.results()[0].content, /no set email/);
    t.claude.replies.push({ tools: [['read_set_email', {}]] }, { tools: [['build_sunday', { service: 'Sunday 12 06 26' }]] }, { text: 'Building.' });
    t.say('Sunday, December 6\n1. Slow (A)\nhttps://www.multitracks.com/songs/Artist/Album/Slow/\n');
    await until('the question', t.asked, 10_000);
    const built = path.join(d.root, 'Sessions & Temps', 'Sunday 12 06 26 Project', 'Sunday 12 06 26.als');
    assert.equal(t.asked()!.text, 'Build Sunday 12 06 26');
    assert.ok(!existsSync(built));
    t.send('assistantAnswer', { question: t.asked()!.id, yes: true });
    await t.waitDone();
    const progress = async () => (await fetch(`http://127.0.0.1:${t.server.port}/api/sundays/progress`)).json() as Promise<{ building: string | null; builds: Record<string, { state: string; error: string | null }> }>;
    let last = await progress();
    for (let i = 0; i < 200 && last.building; i++) {
      await new Promise((r) => setTimeout(r, 50));
      last = await progress();
    }
    assert.deepEqual([last.builds['Sunday 12 06 26'].state, last.builds['Sunday 12 06 26'].error], ['done', null]);
    assert.ok(existsSync(built));
    t.claude.replies.push({ tools: [['build_sunday', { service: 'Sunday 12 06 26' }]] }, { text: 'Already there.' });
    t.say('Build it again');
    await until('refused', () => t.view().items.at(-1)?.text === 'Already there.');
    assert.match(t.results()[0].content, /never builds over a session/);
  } finally { await t.done(); }
});

test('a song with two prepped versions: the one the person names in the chat is the one built', async () => {
  const d = await drive({ 'Slow-Album-G-72.00bpm': songs['Slow-Album-G-72.00bpm'] });
  await finishedSunday(d.root);
  await writeFile(path.join(d.root, 'Sessions & Temps', 'Hope Multitracks Temp.als'), gzipSync(referenceSet(d.refDir, path.join(d.root, 'Click and Guide Samples'))));
  const first = d.dirs['Slow-Album-G-72.00bpm'];
  await prepSong(d.config, first, 'Slow.als');
  const second = path.join(path.dirname(first), 'Slow-Album-A-72.00bpm');
  await cp(first, second, { recursive: true });
  const session = path.join(second, 'Slow.als');
  const t = await setup({ root: d.root });
  try {
    const email = 'Sunday, December 6\n1. Slow (A)\nhttps://www.multitracks.com/songs/Artist/Album/Slow/\n';
    t.claude.replies.push({ tools: [['read_set_email', {}]] }, { tools: [['build_sunday', { service: 'Sunday 12 06 26' }]] }, { text: 'Which one?' });
    t.say(email);
    await until('asked which', () => t.view().items.at(-1)?.text === 'Which one?' && !t.view().busy, 10_000);
    assert.match(t.results()[0].content, /more than one download fits.*ask the person which/);
    t.claude.replies.push({ tools: [['build_sunday', { service: 'Sunday 12 06 26', versions: [{ song: 1, session: '/not/there.als' }] }]] }, { text: 'No.' });
    t.say('The other one');
    await until('refused', () => t.view().items.at(-1)?.text === 'No.' && !t.view().busy);
    assert.match(t.results()[0].content, /isn't one of the versions/);
    t.claude.replies.push({ tools: [['build_sunday', { service: 'Sunday 12 06 26', versions: [{ song: 1, session }] }]] }, { text: 'Building.' });
    t.say('The one in A');
    await until('the question', t.asked, 10_000);
    assert.match(t.asked()!.detail!, /1\. Slow: Slow-Album-A-72\.00bpm/, 'the card names the version');
    t.send('assistantAnswer', { question: t.asked()!.id, yes: true });
    await t.waitDone();
    const progress = async () => (await fetch(`http://127.0.0.1:${t.server.port}/api/sundays/progress`)).json() as Promise<{ building: string | null; builds: Record<string, { state: string; error: string | null }> }>;
    let last = await progress();
    for (let i = 0; i < 200 && last.building; i++) {
      await new Promise((r) => setTimeout(r, 50));
      last = await progress();
    }
    assert.deepEqual([last.builds['Sunday 12 06 26'].state, last.builds['Sunday 12 06 26'].error], ['done', null]);
    // Session Builder sends its choice the same way; only one of the versions is taken.
    const build = async (sessions: unknown) => (await fetch(`http://127.0.0.1:${t.server.port}/api/sundays/build`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: email.replace('December 6', 'December 13'), name: 'Sunday 12 13 26', after: ['stop'], sessions }) })).json() as Promise<{ ok?: boolean; error?: string }>;
    assert.match((await build(['/not/there.als'])).error!, /isn't one of the versions/);
    assert.deepEqual(await build([session]), { ok: true });
    for (let i = 0; i < 200 && (i === 0 || last.building); i++) {
      await new Promise((r) => setTimeout(r, 50));
      last = await progress();
    }
    assert.deepEqual([last.builds['Sunday 12 13 26'].state, last.builds['Sunday 12 13 26'].error], ['done', null]);
  } finally { await t.done(); }
});

test('mutes, solos, faders and outputs: each waits for Yes, then changes just those tracks', async () => {
  const t = await setup();
  try {
    // One request: nothing in Live differs until Yes, then exactly what the card said.
    const ask = async (tool: string, input: unknown, title: string | RegExp) => {
      const live = () => JSON.stringify([[...t.fake.muted], [...t.fake.soloed], [...t.fake.volumes], [...t.fake.outputs]]);
      const before = live();
      t.claude.replies.push({ tools: [[tool, input]] }, { text: 'OK.' });
      t.say(tool);
      const q = await t.waitAsked();
      if (typeof title === 'string') assert.equal(q.text, title); else assert.match(q.text, title);
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(live(), before, `${tool}: nothing before Yes`);
      t.send('assistantAnswer', { question: q.id, yes: true });
      await until('the change', () => !t.view().busy && !t.asked());
      assert.equal(t.view().items.findLast((i) => i.who === 'change')!.state, 'done', t.results()[0].content);
      return q.detail!;
    };
    t.claude.replies.push({ tools: [['get_tracks', { search: 'keys' }]] }, { text: 'Keys.' });
    t.say('How loud is Keys?');
    await until('the answer', () => t.view().items.at(-1)?.text === 'Keys.' && !t.view().busy);
    const seen = JSON.parse(t.results()[0].content);
    assert.deepEqual(seen.tracks, [{ id: '1:Keys', name: 'Keys', in: null, muted: false, soloed: false, level: '0.0 dB', output: 'Main' }]);
    assert.ok(seen.interfaceOutputs.includes('Out 5'));

    assert.match(await ask('mute_tracks', { tracks: ['1:Keys', '2:Synth'], muted: true }, 'Mute 2 tracks'), /Keys\nSynth/);
    assert.deepEqual([...t.fake.muted], [1, 2]);
    await ask('mute_tracks', { tracks: ['1:Keys', '2:Synth'], muted: false }, 'Unmute 2 tracks');
    assert.equal(t.fake.muted.size, 0);
    await ask('solo_tracks', { tracks: ['1:Keys'], soloed: true }, 'Solo Keys');
    assert.deepEqual([...t.fake.soloed], [1]);
    await ask('solo_tracks', { tracks: ['1:Keys'], soloed: false }, 'Unsolo Keys');
    assert.equal(t.fake.soloed.size, 0);

    await ask('set_levels', { levels: [{ track: '1:Keys', db: -3 }] }, 'Move Keys from 0.0 dB to −3.0 dB');
    assert.equal(t.fake.volumeOf(1).text, '-3.0 dB');
    await ask('set_levels', { levels: [{ track: '1:Keys', db: -30 }, { track: 'master', db: null }] }, 'Move 2 faders');
    assert.ok(Math.abs(Number.parseFloat(t.fake.volumeOf(1).text) + 30) < 0.06, 'the curve below -18 dB');
    assert.equal(t.fake.volumeOf(-1).text, '-inf dB');
    assert.equal(t.fake.volumeOf(2).text, '0.0 dB', 'the other track is left alone');

    await ask('set_outputs', { outputs: [{ track: '1:Keys', to: 'Out 5' }] }, 'Send Keys to Out 5');
    assert.deepEqual(t.fake.outputOf(1), { type: 'Ext. Out', channel: '5' });
    await ask('set_outputs', { outputs: [{ track: '1:Keys', to: 'Normal' }] }, 'Send Keys to Main');
    assert.equal(t.fake.outputOf(1).type, 'Main');
  } finally { await t.done(); }
});

test('mixer changes that make no sense are refused before anything is asked, and none are made while Live plays', async () => {
  const t = await setup();
  try {
    const wrong: Array<[string, unknown, RegExp]> = [
      ['mute_tracks', { tracks: ['2:Keys'], muted: true }, /no track "2:Keys"/],
      ['mute_tracks', { tracks: [], muted: true }, /at least one track/],
      ['mute_tracks', { tracks: ['1:Keys'], muted: false }, /Already unmuted/],
      ['mute_tracks', { tracks: ['1:Keys'] }, /true or false/],
      ['set_levels', { levels: [{ track: '1:Keys', db: 12 }] }, /-60 to 6/],
      ['set_levels', { levels: [{ track: '1:Keys', db: -3 }, { track: '1:Keys', db: -6 }] }, /twice/],
      ['set_outputs', { outputs: [{ track: '1:Keys', to: 'Out 99' }] }, /can't go to "Out 99"/],
      ['set_outputs', { outputs: [{ track: '1:Keys', to: 'Synth' }] }, /can't go to "Synth"/],
    ];
    t.claude.replies.push({ tools: wrong.map(([name, input]) => [name, input]) }, { text: 'No.' });
    t.say('Do odd things');
    await until('the answer', () => t.view().items.at(-1)?.text === 'No.' && !t.view().busy);
    wrong.forEach(([, , why], i) => assert.match(t.results()[i].content, why));
    await t.c.play();
    await until('playing', () => t.c.position.playing);
    t.claude.replies.push({ tools: [['mute_tracks', { tracks: ['1:Keys'], muted: true }], ['set_levels', { levels: [{ track: 'master', db: -6 }] }]] }, { text: 'Playing.' });
    t.say('Mute Keys');
    await until('the answer', () => t.view().items.at(-1)?.text === 'Playing.' && !t.view().busy);
    for (const r of t.results()) assert.match(r.content, /Live is playing/);
    assert.ok(!t.view().items.some((i) => i.who === 'change'));
    assert.deepEqual([t.fake.muted.size, t.fake.volumes.size], [0, 0]);
  } finally { await t.done(); }
});

/** The fake Live's set saved as a file, and Session Builder's changes really made to it: found, backed up,
 * written and opened again in the fake Live (what each change does to the set is made up). */
async function saved(t: Awaited<ReturnType<typeof setup>>) {
  t.fake.set.tracks = t.fake.set.tracks.slice(0, 2); // audio only
  await t.c.refresh();
  const xml = () => `<?xml version="1.0" encoding="UTF-8"?>
<Ableton>
	<LiveSet>
		<Tracks>${t.fake.set.tracks.map((tr) => `
			<AudioTrack Id="${tr.index}">
				<Name><EffectiveName Value="${tr.name}" /></Name>
				<ArrangerAutomation><Events>${tr.clips.map((c) => `
					<AudioClip Id="${c.index}" Time="${c.start}"><CurrentStart Value="${c.start}" /><CurrentEnd Value="${c.end}" /><PitchCoarse Value="${c.pitch}" /></AudioClip>`).join('')}
				</Events></ArrangerAutomation>
			</AudioTrack>`).join('')}
		</Tracks>
		<Locators><Locators>${t.fake.set.cues.map((c, i) => `
			<Locator Id="${i}"><Time Value="${c.time}" /><Name Value="${c.name}" /></Locator>`).join('')}
		</Locators></Locators>
	</LiveSet>
</Ableton>`;
  const file = path.join(t.dir, 'Sunday.als');
  const save = () => writeFile(file, gzipSync(xml()));
  await save();
  let clock = Date.now();
  let extra = 0;
  const opts = () => ({
    files: async () => [file], now: new Date((clock += 1000)),
    open: async (f: string) => {
      const a = readArrangement(gunzipSync(await readFile(f)).toString('utf8'));
      t.fake.set.cues = a.locators.map((l) => ({ name: l.name, time: l.time }));
      for (const tr of t.fake.set.tracks) tr.clips = a.clips.filter((c) => c.track === tr.name).map((c, index) => ({ index, name: `c${index}`, start: c.start, end: c.end, isAudio: true, warping: true, pitch: c.pitch }));
      setTimeout(() => void t.c.refresh(), 100);
    },
  });
  // Each change leaves the set different: one more clip at the end.
  const change = async (open: never) => ({ copied: 0, ...await rewriteOpenSet(open, (als) => {
    const at = 1000 + ++extra;
    const text = gunzipSync(als).toString('utf8').replace('</Events>', `<AudioClip Id="${at}" Time="${at}"><CurrentStart Value="${at}" /><CurrentEnd Value="${at + 1}" /><PitchCoarse Value="0" /></AudioClip></Events>`);
    return { als: gzipSync(text), report: {} };
  }, opts()) });
  Object.assign(t.c, { changeSet: change, sectionSet: change, swapSet: change, putBackSet: change });
  t.c.restoreSetFile = (open, f, backup) => restoreOpenSet(open, f, backup, opts());
  t.c.findSession = async (f) => ({ file: f, song: 'Second' });
  /** Ask for one change, press Yes, and wait for the answer. */
  const doIt = async (tool: string, input: unknown = {}) => {
    t.claude.replies.push({ tools: [[tool, input]] }, { text: 'OK.' });
    t.say(tool);
    const q = await t.waitAsked();
    t.send('assistantAnswer', { question: q.id, yes: true });
    await until(tool, () => !t.view().busy && !t.asked(), 10_000);
    const item = t.view().items.findLast((i) => i.who === 'change')!;
    assert.equal(item.state, 'done', `${tool}: ${t.results()[0].content}`);
    return q;
  };
  const refused = async (tool: string) => {
    t.claude.replies.push({ tools: [[tool, {}]] }, { text: 'Refused.' });
    const n = t.view().items.length;
    t.say(tool);
    await until('the refusal', () => t.view().items.length > n + 1 && !t.view().busy);
    assert.ok(!t.asked());
    return t.results()[0].content;
  };
  return { file, save, doIt, refused };
}

test('undo: every kind of song and section change goes back to the exact same set, one at a time', async () => {
  const t = await setup();
  try {
    const { file, doIt, refused } = await saved(t);
    const first = t.id('First');
    const second = t.id('Second');
    const row = (id: string) => t.c.snapshot().rows.find((r) => r.songId === id)!;
    const now = async () => ({
      bytes: (await readFile(file)).toString('base64'),
      live: JSON.stringify([t.fake.set.cues, t.fake.set.tracks.map((x) => x.clips.map((c) => [c.start, c.end, c.pitch]))]),
      remembers: JSON.stringify([t.c.snapshot().rows.map((r) => [r.songId, r.removed, r.swappedFrom, r.tempo]), t.c.snapshot().removedSongs]),
    });
    const changes: Array<[string, () => unknown]> = [
      ['remove_section', () => ({ song: first, section: 1 })],
      ['repeat_section', () => ({ song: second, section: 0, after: 1 })],
      ['put_back_section', () => ({ song: first, removed: row(first).removed[0].id })],
      ['change_song', () => ({ song: second, what: 'earlier' })],
      ['change_song', () => ({ song: second, what: 'gap_longer' })],
      ['change_song', () => ({ song: second, what: 'remove' })],
      ['put_back_song', () => ({ removed: t.c.snapshot().removedSongs[0].id })],
      ['swap_song', () => ({ song: second, session: '/Songs/Second.als' })],
      ['swap_back', () => ({ song: second })],
    ];
    const before = [];
    const cards = [];
    for (const [tool, input] of changes) {
      before.push(await now());
      cards.push((await doIt(tool, input())).text);
      assert.notEqual((await now()).bytes, before.at(-1)!.bytes);
    }
    for (let i = changes.length - 1; i >= 0; i--) {
      const q = await doIt('undo_last');
      assert.equal(q.text, `Undo: ${cards[i]}`);
      assert.match(q.detail!, /exactly how it was before that\. Save the set/);
      assert.deepEqual(await now(), before[i], `after undoing ${cards[i]}`);
    }
    assert.match(await refused('undo_last'), /nothing to undo/);
    assert.equal((await readdir(path.join(t.dir, 'Backup'))).length, changes.length * 2, 'the undone sets are kept too');
  } finally { await t.done(); }
});

test('undo: a set saved in Live since says what else goes, and nothing is lost', async () => {
  const t = await setup();
  try {
    const { file, save, doIt } = await saved(t);
    const before = await readFile(file);
    await doIt('remove_section', { song: t.id('First'), section: 1 });
    t.fake.set.tracks[1].clips[0].pitch = 0;
    t.fake.set.cues.push({ name: 'Extra', time: 70 }); // changed in Live and saved
    await t.c.refresh();
    await save();
    const theirs = await readFile(file);
    const q = await doIt('undo_last');
    assert.match(q.detail!, /saved in Live since, so anything else changed after it goes too/);
    assert.deepEqual(await readFile(file), before);
    const kept = await Promise.all((await readdir(path.join(t.dir, 'Backup'))).map((f) => readFile(path.join(t.dir, 'Backup', f))));
    assert.ok(kept.some((b) => b.equals(theirs)), 'the set as they saved it is in the Backup folder');
  } finally { await t.done(); }
});

test('undo: refused, with nothing written, when Live has unsaved changes or the backup is gone', async () => {
  const t = await setup();
  try {
    const { file, doIt } = await saved(t);
    await doIt('remove_section', { song: t.id('First'), section: 1 });
    const after = await readFile(file);
    const fails = async (why: RegExp) => {
      t.claude.replies.push({ tools: [['undo_last', {}]] }, { text: 'OK.' });
      t.say('Undo that');
      t.send('assistantAnswer', { question: (await t.waitAsked()).id, yes: true });
      await until('the answer', () => !t.view().busy && !t.asked());
      assert.match(t.results()[0].content, why);
      assert.deepEqual(await readFile(file), after);
    };
    t.fake.set.cues[1].time += 1;
    await fails(/Save the set in Live/);
    t.fake.set.cues[1].time -= 1;
    const [backup] = await readdir(path.join(t.dir, 'Backup'));
    await unlink(path.join(t.dir, 'Backup', backup));
    await fails(/isn't in the Backup folder any more/);
  } finally { await t.done(); }
});

test('undo: keys, tempos, mutes, solos, faders and outputs go back to exactly what they were, last first', async () => {
  const t = await setup();
  try {
    const { doIt, refused } = await saved(t);
    const first = t.id('First');
    t.fake.volumes.set(1, 0.3123);
    t.fake.outputs.set(1, { type: 'Ext. Out', channel: '3/4' });
    t.fake.muted.add(0);
    const now = () => JSON.stringify([
      t.fake.set.cues, t.fake.set.tracks.map((x) => x.clips.map((c) => c.pitch)), [...t.fake.muted], [...t.fake.soloed],
      t.fake.volumeOf(1), t.fake.volumeOf(-1), t.fake.outputOf(1), t.c.snapshot().rows.map((r) => r.tempo),
    ]);
    const changes: Array<[string, unknown]> = [
      ['change_key', { song: first, key: 'A' }],
      ['change_key', { song: first, key: 'Bb' }],
      ['change_tempo', { song: first, bpm: 93 }],
      ['mute_tracks', { tracks: ['0:Click [nokey]', '1:Keys'], muted: true }],
      ['solo_tracks', { tracks: ['1:Keys'], soloed: true }],
      ['set_levels', { levels: [{ track: '1:Keys', db: -6 }, { track: 'master', db: -40 }] }],
      ['set_outputs', { outputs: [{ track: '1:Keys', to: 'Out 5' }] }],
    ];
    const before: string[] = [];
    for (const [tool, input] of changes) {
      before.push(now());
      await doIt(tool, input);
      assert.notEqual(now(), before.at(-1));
    }
    for (let i = changes.length - 1; i >= 0; i--) {
      const q = await doIt('undo_last');
      assert.match(q.text, /^Undo: /);
      assert.equal(now(), before[i], q.text);
    }
    assert.match(await refused('undo_last'), /nothing to undo/, 'Click was muted already, so it stays muted');
    // Put back by hand already: skipped. And never in another set.
    await doIt('mute_tracks', { tracks: ['1:Keys'], muted: true });
    await doIt('solo_tracks', { tracks: ['1:Keys'], soloed: true });
    t.fake.soloed.clear();
    assert.equal((await doIt('undo_last')).text, 'Undo: unmute Keys');
    await doIt('mute_tracks', { tracks: ['1:Keys'], muted: true });
    t.fake.set.tracks[0].name = 'Other';
    assert.match(await refused('undo_last'), /aren't the same as when it was done/);
    assert.ok(t.fake.muted.has(1));
  } finally { await t.done(); }
});

test('there is no tool that plays, stops, or touches Oh CRAP!, and every tool either looks or asks', () => {
  const tools = assistantTools({ controller: {} } as never);
  assert.deepEqual(tools.map((t) => t.name), ['get_set', 'get_tracks', 'list_prepped_songs', 'list_new_songs', 'preview_prep', 'read_set_email', 'build_progress',
    'change_key', 'change_tempo', 'mute_tracks', 'solo_tracks', 'set_levels', 'set_outputs', 'change_song', 'put_back_song', 'remove_section', 'repeat_section', 'put_back_section', 'swap_song', 'swap_back', 'undo_last', 'prep_song', 'build_sunday']);
  for (const t of tools) assert.equal(Number(!!t.read) + Number(!!t.propose), 1, t.name);
});

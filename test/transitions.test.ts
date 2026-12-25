// How a song goes into the next one: Stop, or AutoLink (straight in, with no gap).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LiveClient } from '../src/liveClient.ts';
import { Controller } from '../src/controller.ts';
import { linkArrived } from '../src/planning.ts';
import { keepTransition } from '../src/setlist.ts';
import { loadStore } from '../src/store.ts';
import { FakeLive, demoSet } from './fakeLive.ts';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** First 0–32 STOP, Second 40–72 STOP, Third 72–104 STOP: Third starts right at Second's STOP. */
async function setup(change: (f: FakeLive) => void = () => {}) {
  const live = demoSet();
  live.cues = [{ name: 'First (G)', time: 0 }, { name: 'STOP', time: 32 }, { name: 'Second (A)', time: 40 }, { name: 'STOP', time: 72 }, { name: 'Third (B)', time: 72 }, { name: 'STOP', time: 104 }];
  live.songLength = 104;
  const fake = new FakeLive(live);
  change(fake);
  const port = await fake.start();
  const client = new LiveClient({ port, timeoutMs: 300, heartbeatMs: 60_000 });
  const file = path.join(await mkdtemp(path.join(os.tmpdir(), 'ablecon-trans-')), 's.json');
  const c = new Controller(client, file);
  c.scanSettleMs = 5;
  c.panicFadeMs = 20;
  const errors: string[] = [];
  c.on('notice', (n) => n.level === 'error' && errors.push(n.text));
  await c.init();
  await client.start();
  const until = async (cond: () => boolean, what = '', ms = 3000) => { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error(`timed out: ${what}`); await wait(3); } };
  await until(() => c.songs.length === 3 && c.tracks.length > 0);
  await c.loopOff();
  const id = (n: string) => c.songs.find((s) => s.name === n)!.id;
  /** Live plays on to a beat (or until it stops), reporting as it goes; returns the beats reported. */
  const play = async (until: (beats: number) => boolean, step = 0.18) => {
    const seen: number[] = [];
    for (let i = 0; i < 700 && fake.set.playing && !until(fake.set.beats); i++) {
      fake.set.beats += step;
      fake.pushPosition();
      seen.push(fake.set.beats);
      await wait(3);
    }
    await wait(20);
    return seen;
  };
  return { fake, c, file, errors, until, id, play, done: () => { client.stop(); fake.close(); } };
}
type S = Awaited<ReturnType<typeof setup>>;
const jumps = (s: S) => s.fake.calls.filter((x) => x.method === 'jump_at').map((x) => [x.args.at, x.args.to]);
const count = (s: S, m: string) => s.fake.calls.filter((x) => x.method === m).length;

test('AutoLink: the next song starts right where the STOP is, with its tempo and key, and plays on', async () => {
  const s = await setup();
  try {
    await s.c.setTransition(s.id('First'), 'link');
    await s.c.setTempo(s.id('Second'), 90);
    await s.c.start(s.id('First'));
    const plain = count(s, 'jump');
    const seen = await s.play((b) => b > 45);
    assert.deepEqual(jumps(s), [[32, 40]], 'asked for once, ahead');
    assert.equal(count(s, 'jump'), plain, 'no second, late jump');
    const i = seen.findIndex((b) => b > 35);
    assert.ok(seen[i - 1] < 32 && Math.abs((seen[i] - 40) - (seen[i - 1] + 0.18 - 32)) < 0.19, `${seen[i - 1]} -> ${seen[i]}: no beat lost or added`);
    assert.ok(s.fake.set.playing);
    assert.equal(s.fake.set.tempo, 90);
    assert.equal(s.c.cuedId, s.id('Second'));
    // Second has no choice of its own: it stops, and Third is ready.
    await s.play(() => false);
    assert.equal(s.fake.set.playing, false);
    await s.until(() => s.c.cuedId === s.id('Third'));
    assert.deepEqual(s.errors, []);
  } finally { s.done(); }
});

test('AutoLink follows the setlist, not the arrangement, and a queued song wins', async () => {
  const s = await setup();
  try {
    await s.c.reorder([s.id('First'), s.id('Third'), s.id('Second')]);
    await s.c.setTransition(s.id('First'), 'link');
    await s.c.start(s.id('First'));
    // Into Third: the moment before its start is in Second, which ends there with a STOP: that must not stop it.
    await s.play((b) => b > 75);
    assert.ok(s.fake.set.playing && s.fake.set.beats > 75);
    assert.deepEqual(jumps(s), [[32, 72]]);
    assert.equal(s.c.cuedId, s.id('Third'));
    await s.c.stop();
    await wait(20);
    await s.c.start(s.id('First'));
    await s.play((b) => b > 25);
    await s.c.cue(s.id('Second'));
    await s.play((b) => b > 45);
    assert.deepEqual(jumps(s).slice(1), [[32, 72], [32, 40]], 'moved to the queued song');
    assert.equal(s.c.cuedId, s.id('Second'));
    assert.ok(s.fake.set.playing);
  } finally { s.done(); }
});

test('AutoLink into a song that starts right at the STOP: Live just plays on', async () => {
  const s = await setup();
  try {
    await s.c.setTransition(s.id('Second'), 'link');
    await s.c.start(s.id('Second'));
    const before = count(s, 'jump');
    await s.play((b) => b > 78);
    assert.ok(s.fake.set.playing && s.fake.set.beats < 80);
    assert.equal(jumps(s).length + count(s, 'jump') - before, 0);
    assert.equal(s.c.cuedId, s.id('Third'));
  } finally { s.done(); }
});

test('Stop chosen, a stop, a loop of the last section, or Oh CRAP!: no going on', async () => {
  const s = await setup();
  try {
    const first = s.id('First');
    await s.c.setTransition(first, 'link');
    // Changed back to Stop just before the end: the waiting jump is taken back.
    await s.c.start(first);
    await s.play((b) => b > 25);
    assert.ok(s.fake.scheduled);
    await s.c.setTransition(first, 'stop');
    await s.play(() => false);
    assert.equal(s.fake.set.playing, false);
    assert.equal(s.fake.scheduled, null);
    await s.until(() => s.fake.set.beats === 40);
    // Looping the last section holds it; loop off, it goes on.
    await s.c.setTransition(first, 'link');
    await s.c.start(first);
    await s.play((b) => b > 20);
    s.fake.set.loop = { enabled: true, start: 16, length: 16 };
    await s.play((b) => b > 30);
    assert.equal(s.fake.scheduled, null);
    s.fake.set.loop = { enabled: false, start: 16, length: 16 };
    s.fake.set.beats = 20;
    await s.play((b) => b > 25);
    assert.ok(s.fake.scheduled);
    // Stopped by hand: nothing is left waiting.
    await s.c.stop();
    assert.equal(s.fake.scheduled, null);
    await wait(20);
    // Oh CRAP! close to the end: it fades out and stops, and the next song never starts.
    await s.c.start(first);
    await s.play((b) => b > 28);
    assert.ok(s.fake.scheduled);
    s.c.panicPhase = 'fadingOut';
    const seen = await s.play(() => false);
    assert.equal(s.fake.set.playing, false);
    assert.ok(Math.max(...seen) < 33, String(Math.max(...seen)));
    s.c.panicPhase = 'idle';
  } finally { s.done(); }
});

test('AutoLink with an older Remote Script: Ablecon jumps itself at the STOP, as before', async () => {
  const s = await setup((f) => { const h = (f as never as { handle: (m: string, a: unknown) => unknown }); const real = h.handle.bind(f); h.handle = (m, a) => { if (m === 'jump_at') throw new Error("unknown method 'jump_at'"); return real(m, a); }; });
  try {
    await s.c.setTransition(s.id('First'), 'link');
    await s.c.start(s.id('First'));
    await s.play((b) => b > 45);
    assert.ok(s.fake.set.playing);
    assert.equal(s.c.cuedId, s.id('Second'));
    assert.deepEqual(s.errors, []);
  } finally { s.done(); }
});

test('Settings decides for songs without a choice; the last song always stops; choices are kept with the set', async () => {
  const s = await setup();
  try {
    const rows = () => s.c.snapshot().rows.map((r) => r.transition);
    assert.deepEqual(rows(), ['stop', 'stop', 'stop']);
    await s.c.updateSettings({ endOfSong: 'next' });
    await s.c.setTransition(s.id('First'), 'stop');
    assert.deepEqual(rows(), ['stop', 'link', 'link']);
    await s.c.start(s.id('Third'));
    await s.play(() => false);
    assert.equal(s.fake.set.playing, false);
    await s.c.refresh();
    assert.equal(rows()[0], 'stop');
    assert.deepEqual((await loadStore(s.file)).sets[0].transitions, { first: 'stop' });
    await assert.rejects(s.c.setTransition(s.id('First'), 'boom'), /Stop or AutoLink/);
  } finally { s.done(); }
});

test('two songs that run together have no choice to make', async () => {
  const s = await setup((f) => { f.set.cues = f.set.cues.filter((c) => c.time !== 32); });
  try {
    assert.equal(s.c.snapshot().rows[0].transition, 'flow');
    await assert.rejects(s.c.setTransition(s.id('First'), 'link'), /Separate/);
  } finally { s.done(); }
});

test('a song swapped in goes into the next one as the song before it did', () => {
  const file = { version: 1 as const, entries: [], settings: {} as never, transitions: { first: 'link' as const } };
  assert.equal(keepTransition(file, 'first', 'New Song').transitions!['new song'], 'link');
  assert.equal(keepTransition(file, 'other', 'New Song'), file);
});

test('when a jump counts as made', () => {
  const link = { from: 0, at: 32, to: 33, next: 'x' };
  const at = (prev: number, now: number, playing = true) => linkArrived(link, { beats: prev }, { beats: now, playing });
  assert.equal(at(31, 31.8), false, 'still in the song before, though close to the next');
  assert.equal(at(31.8, 32.8), true);
  assert.equal(at(31.8, 32.8, false), false);
  assert.equal(at(31.8, 60), false, 'somewhere else');
});

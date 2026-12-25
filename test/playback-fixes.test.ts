// Bugs found in the review before 1.25.1: what playback, tempo reading and Session Builder do in odd moments.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LiveClient } from '../src/liveClient.ts';
import { Controller } from '../src/controller.ts';
import { FakeLive, demoSet } from './fakeLive.ts';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function setup(change: (l: ReturnType<typeof demoSet>) => void = () => {}) {
  const live = demoSet();
  change(live);
  const fake = new FakeLive(live);
  const port = await fake.start();
  const client = new LiveClient({ port, timeoutMs: 300, heartbeatMs: 60_000 });
  const c = new Controller(client, path.join(await mkdtemp(path.join(os.tmpdir(), 'ablecon-review-')), 's.json'));
  c.scanSettleMs = 5;
  await c.init();
  await client.start();
  const until = async (cond: () => boolean, ms = 3000) => { const end = Date.now() + ms; while (!cond()) { if (Date.now() > end) throw new Error('timed out'); await wait(5); } };
  await until(() => c.songs.length === 2 && c.tracks.length > 0);
  await c.loopOff(); // the first read is over
  return { fake, c, until, id: (n: string) => c.songs.find((s) => s.name === n)!.id, done: () => { client.stop(); fake.close(); } };
}

test('Live stopped in one set, then another set opened: its first song is never muted', async () => {
  const s = await setup();
  try {
    await s.c.start(s.id('First'));
    s.fake.set.beats = 12; s.fake.pushPosition();
    await s.until(() => s.c.position.beats === 12);
    await s.c.stop();
    // Another set: one long song, whose stems start where First did and go on past its end.
    s.fake.set.cues = [{ name: '*Long (G)', time: 0 }, { name: 'Verse', time: 0 }, { name: 'Chorus', time: 60 }, { name: '--', time: 120 }] as never;
    s.fake.set.tracks = [{ index: 0, name: 'Pad', parents: [], isMidi: false, isAudio: true, isGroup: false, pitchDevices: [], clips: [{ index: 0, name: 'pad', start: 0, end: 120, isAudio: true, warping: true, pitch: 0 }] }];
    s.fake.pushChanged('cues');
    await s.until(() => s.c.songs[0]?.name === 'Long');
    await s.c.loopOff();
    await s.c.jumpToSection(s.id('Long'), 1);
    await wait(30);
    await s.c.play();
    await wait(50);
    assert.deepEqual([...s.fake.muted], []);
  } finally { s.done(); }
});

test('a section tapped while stopped, then Play at once: plays from that section', async () => {
  const s = await setup();
  try {
    const song = s.c.songs[0];
    const i = song.sections.length - 1;
    void s.c.jumpToSection(song.id, i);
    await s.c.play();
    const at = s.fake.calls.filter((x) => x.method === 'play_from').at(-1)!.args.beats;
    assert.equal(at, song.sections[i].start);
  } finally { s.done(); }
});

test('reading tempos cut short by Live not answering: the playhead goes back where it was', async () => {
  const s = await setup();
  try {
    await s.c.cue(s.id('First'));
    await wait(20);
    s.fake.set.beats = 6; s.fake.pushPosition();
    await s.until(() => s.c.position.beats === 6);
    let n = 0; // Live answers the reads, but not the second song's
    const orig = s.fake.set.cues;
    const t = setInterval(() => { if (s.fake.calls.filter((x) => x.method === 'jump').at(-1)?.args.beats === s.c.songs[1].start && !n) { n = 1; s.fake.ignore.add('state'); setTimeout(() => s.fake.ignore.delete('state'), 320); } }, 1);
    await s.c.refresh().catch(() => {});
    clearInterval(t);
    assert.equal(n, 1, 'cut short');
    await wait(50);
    assert.equal(s.fake.set.beats, 6);
    assert.ok(orig);
  } finally { s.done(); }
});

test('no change of the saved set while Oh CRAP! has the faders down', async () => {
  const s = await setup();
  try {
    let ran = 0;
    s.c.changeSet = async () => { ran++; return { file: '/x.als', backup: '/b.als', report: {} as never }; };
    s.c.panicPhase = 'stopped';
    await s.c.changeSession(s.c.songs[1].id, 'remove').catch(() => {});
    assert.equal(ran, 0);
  } finally { s.done(); }
});

for (const how of ['stop', 'loop', 'next'] as const) {
  test(`from the gap between songs into a song with its own tempo (${how}): it plays at that tempo`, async () => {
    const s = await setup();
    try {
      s.fake.tempoMap = [[0, 120], [40, 130]];
      const second = s.id('Second');
      await s.c.setTempo(second, 90);
      await s.c.cue(second);
      await wait(20);
      for (const beats of [5, 35]) { // clicked in Live: into First, then into the gap after it
        s.fake.set.beats = beats; s.fake.pushPosition();
        await s.until(() => s.c.position.beats === beats);
        await wait(20);
      }
      if (how === 'stop') await s.c.stop();
      else if (how === 'loop') await s.c.toggleLoop(second, 0);
      else await s.c.nextSection();
      await wait(20);
      await s.c.play();
      await wait(20);
      assert.equal(s.fake.set.tempo, 90);
    } finally { s.done(); }
  });
}

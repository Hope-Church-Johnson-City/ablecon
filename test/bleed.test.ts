// A stopped song's stems ringing into the next (src/bleed.ts, controller muteBleed/unmuteBleed). Jeremy,
// Sunday 11/29: a song that runs straight into the next was stopped part-way, the next song was cued and
// played, and the stopped song's stems (which run on under the next song's start) were heard too.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { bleedTracks } from '../src/bleed.ts';
import { LiveClient } from '../src/liveClient.ts';
import { Controller } from '../src/controller.ts';
import { FakeLive, demoSet } from './fakeLive.ts';
import type { AudioTrackInfo } from '../src/waveform.ts';

const clip = (start: number, end: number) => ({ name: 'c', start, end, file: null, warping: true, startMarker: 0, endMarker: 0, looping: false, loopStart: 0, loopEnd: 0, gain: 1, muted: false, warpMarkers: [] });
const track = (index: number, name: string, clips: Array<[number, number]>, parents: string[] = [], muted = false): AudioTrackInfo =>
  ({ index, name, parents, muted, clips: clips.map(([a, b]) => clip(a, b)) } as unknown as AudioTrackInfo);

test('which of the stopped song\'s tracks would ring into where playback starts', () => {
  const first = { start: 0, end: 40 };
  const second = { start: 40, end: 72 };
  const tracks = [
    track(0, 'Pad', [[0, 48]], ['First']), // rings 8 beats into Second
    track(1, 'Keys', [[0, 32]], ['First']), // ends before Second
    track(2, 'Guide', [[0, 48]]), // never muted
    track(3, 'Click Track', [[0, 48]]),
    track(4, 'Sections', [[0, 48]]),
    track(5, 'Shared', [[0, 48], [44, 72]]), // Second plays on it too: left alone
    track(6, 'Drums', [[0, 48]], ['First'], true), // already muted by hand: not ours
    track(7, 'Bass', [[40, 72]], ['Second']), // Second's own
  ];
  assert.deepEqual(bleedTracks(first, 40, second, tracks, 'Sections').map((t) => t.name), ['Pad']);
  assert.deepEqual(bleedTracks(first, 50, second, tracks, 'Sections').map((t) => t.name), [], 'started after the tails end');
  assert.deepEqual(bleedTracks(first, 10, first as never, tracks, 'Sections'), [], 'the stopped song itself: nothing muted');
});

async function setup() {
  const live = demoSet();
  live.cues = live.cues.filter((c) => c.name !== '--'); // First runs straight into Second at 40
  // First's Pad rings on 8 beats under Second's start, as stems of a song that runs into the next do.
  live.tracks.push({ index: 3, name: 'Pad', parents: [], isMidi: false, isAudio: true, isGroup: false, pitchDevices: [],
    clips: [{ index: 0, name: 'pad', start: 0, end: 48, isAudio: true, warping: true, pitch: 0 }] });
  const fake = new FakeLive(live);
  const port = await fake.start();
  const client = new LiveClient({ port, timeoutMs: 500, heartbeatMs: 60_000 });
  const controller = new Controller(client, path.join(await mkdtemp(path.join(os.tmpdir(), 'ablecon-bleed-')), 's.json'));
  controller.scanSettleMs = 5;
  await controller.init();
  await client.start();
  const until = async (cond: () => boolean, ms = 3000) => {
    const end = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  await until(() => controller.songs.length === 2 && controller.snapshot().tracks.length === 4);
  const id = (name: string) => controller.songs.find((s) => s.name === name)!.id;
  const muted = () => [...(fake as unknown as { muted: Set<number> }).muted].sort();
  const notices: string[] = [];
  controller.on('notice', (n) => notices.push(n.text));
  return { fake, controller, until, id, muted, notices, done: () => { client.stop(); fake.close(); } };
}

test('stopped part-way through a song that runs into the next: the next song plays without its stems, which come back on at Stop', async () => {
  const { fake, controller, until, id, muted, notices, done } = await setup();
  try {
    await controller.start(id('First'));
    fake.set.beats = 12;
    fake.pushPosition();
    await until(() => controller.position.beats === 12);
    await controller.stop(); // the band got lost
    await controller.cue(id('Second'));
    await controller.play();
    assert.deepEqual(muted(), [3], 'First\'s Pad, ringing into Second, is muted before Second starts');
    assert.ok(notices.some((t) => /Muted "First"'s stems \(1\) so they don't ring into "Second"/.test(t)), notices.join(' | '));
    fake.set.beats = 60;
    fake.pushPosition();
    await until(() => controller.position.beats === 60);
    assert.deepEqual(muted(), [3], 'still muted while Second plays');
    await controller.stop();
    await until(() => muted().length === 0);
    assert.equal(controller.bleed, null);
    // Played again from Second: First wasn't the song stopped in, so nothing is muted.
    await controller.play();
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(muted(), []);
  } finally {
    done();
  }
});

test('the same song started again isn\'t muted; Play in Live itself mutes too; moving into another song unmutes', async () => {
  const { fake, controller, until, id, muted, done } = await setup();
  try {
    await controller.start(id('First'));
    fake.set.beats = 12;
    fake.pushPosition();
    await until(() => controller.position.beats === 12);
    await controller.stop();
    await controller.start(id('First')); // from the top of the same song
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(muted(), [], 'starting the stopped song again mutes nothing');
    fake.set.beats = 20;
    fake.pushPosition();
    await until(() => controller.position.beats === 20);
    await controller.stop();
    // Cue Second, then Play pressed in Live (not through Ablecon).
    await controller.cue(id('Second'));
    fake.set.playing = true;
    fake.pushPosition();
    await until(() => muted().length === 1);
    assert.deepEqual(muted(), [3]);
    // Playback moves back into First (a jump): First's stems are needed again.
    fake.set.beats = 8;
    fake.pushPosition();
    await until(() => muted().length === 0);
  } finally {
    done();
  }
});

test('a track muted by hand stays muted', async () => {
  const { fake, controller, until, id, muted, done } = await setup();
  try {
    await until(() => controller.snapshot().tracks.some((t) => t.name === 'Pad'));
    await controller.setMute(3, 'Pad', true);
    await controller.start(id('First'));
    fake.set.beats = 12;
    fake.pushPosition();
    await until(() => controller.position.beats === 12);
    await controller.stop();
    await controller.cue(id('Second'));
    await controller.play();
    assert.equal(controller.bleed, null, 'nothing of ours to mute');
    await controller.stop();
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(muted(), [3], 'and Stop doesn\'t unmute it');
  } finally {
    done();
  }
});

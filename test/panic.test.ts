// PANIC (src/panic.ts and the controller): fade the playing song out over 2 bars, stop, cue the next
// section; press again to play it and fade back in. Against the fake Live over UDP.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LiveClient } from '../src/liveClient.ts';
import { Controller } from '../src/controller.ts';
import { fadeAt, fadeMs, panicTargets, resumePoint } from '../src/panic.ts';
import type { AudioTrackInfo } from '../src/waveform.ts';
import type { MixerTrack, Song, TrackInfo } from '../src/types.ts';
import { FakeLive, demoSet } from './fakeLive.ts';

// ---- the logic ---------------------------------------------------------------------------------

test('the fade lasts 2 bars at the playing tempo', () => {
  assert.equal(fadeMs(120, 4), 4000);
  assert.ok(Math.abs(fadeMs(68, 4) - 7058.8) < 0.1, 'King Of Kings at 68 BPM: about 7 seconds');
  assert.equal(fadeMs(120, 3), 3000, '3/4');
  assert.equal(fadeAt(0.85, 0, 0), 0.85);
  assert.equal(fadeAt(0.85, 0, 0.5), 0.425);
  assert.equal(fadeAt(0.85, 0, 2), 0, 'never past the end');
});

const song = (over: Partial<Song> = {}): Song => ({
  id: 'a', name: 'A', key: null, start: 0, end: 64, stopAtEnd: true,
  sections: [{ name: 'Verse', start: 0, end: 16 }, { name: 'Chorus', start: 16, end: 48 }, { name: 'Tag', start: 48, end: 64 }],
  ...over,
});

test('PANIC leaves the next section ready, or the next song after the last section', () => {
  const next = song({ id: 'b', name: 'B', start: 72, end: 120 });
  assert.deepEqual(resumePoint(song(), 10, next), { songId: 'a', beats: 16, label: 'Chorus' });
  assert.deepEqual(resumePoint(song(), 16, next), { songId: 'a', beats: 48, label: 'Tag' }, 'at a section start: the one after');
  assert.deepEqual(resumePoint(song(), 50, next), { songId: 'b', beats: 72, label: 'B' });
  assert.deepEqual(resumePoint(song(), 50, null), { songId: 'a', beats: 0, label: 'A' }, 'last song: its start');
});

test('PANIC fades the song\'s group(s) and loose stems, never click, guide, Sections or the last song\'s tails', () => {
  const clip = (start: number, end: number) => ({ name: 'c', start, end, file: '/a.wav', warping: true, startMarker: 0, endMarker: 0, looping: false, loopStart: 0, loopEnd: 0, muted: false, warpMarkers: [] });
  const at = (index: number, name: string, parents: string[], clips = [clip(0, 64)]): AudioTrackInfo => ({ index, name, parents, muted: false, clips });
  const mixer = (index: number, name: string, parents: string[], isGroup = false, value = 0.85): MixerTrack =>
    ({ index, name, parents, isGroup, muted: false, mutedViaSolo: false, volume: { value, text: '' } });
  const tracks = [
    mixer(0, 'Click Foundations', []), mixer(1, 'Guide', []), mixer(2, 'Sections', []),
    mixer(3, 'Glorious Day', [], true, 0.7), mixer(4, 'Bass', ['Glorious Day']), mixer(5, 'Keys', ['Glorious Day']),
    mixer(6, 'Previous Song', [], true), mixer(7, 'Pad', ['Previous Song']), mixer(8, 'Loop', []),
  ];
  const clips = [
    at(0, 'Click Foundations', []), at(1, 'Guide', []), at(2, 'Sections', []),
    at(4, 'Bass', ['Glorious Day']), at(5, 'Keys', ['Glorious Day']),
    at(7, 'Pad', ['Previous Song'], [clip(0, 8)]), // the last song's tail: 1/8 of the song
    at(8, 'Loop', []), // a stem outside any group
  ];
  assert.deepEqual(panicTargets(song(), clips, tracks, 'Sections'), [
    { index: 3, name: 'Glorious Day', level: 0.7 },
    { index: 8, name: 'Loop', level: 0.85 },
  ]);
});

// ---- the controller against the fake Live ------------------------------------------------------

/** demoSet with each song's stems in a group, like a multitrack set. */
function bandSet() {
  const set = demoSet();
  const add = (name: string, parents: string[], isGroup: boolean, clips: TrackInfo['clips'] = []) =>
    set.tracks.push({ index: set.tracks.length, name, parents, isMidi: false, isAudio: !isGroup, isGroup, pitchDevices: [], clips });
  add('First', [], true);
  add('Bass', ['First'], false, [{ index: 0, name: 'Bass 1', start: 0, end: 32, isAudio: true, warping: true, pitch: 0 }]);
  add('Second', [], true);
  add('Bass', ['Second'], false, [{ index: 0, name: 'Bass 2', start: 40, end: 72, isAudio: true, warping: true, pitch: 0 }]);
  return set; // tracks: 0 Click [nokey], 1 Keys, 2 Synth, 3 First, 4 Bass, 5 Second, 6 Bass
}

async function setup() {
  const fake = new FakeLive(bandSet());
  const port = await fake.start();
  const client = new LiveClient({ port, timeoutMs: 500, heartbeatMs: 60_000 });
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ablecon-panic-'));
  const controller = new Controller(client, path.join(dir, 's.json'));
  controller.scanSettleMs = 5;
  controller.panicFadeMs = 300;
  controller.fadeStepMs = 20;
  await controller.init();
  await client.start();
  const until = async (check: () => boolean, ms = 3000) => {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  await until(() => controller.tracks.length > 0 && controller.songs.length === 2);
  return { fake, controller, until, done: () => { client.stop(); fake.close(); } };
}

test('PANIC: fade out over the fade time, stop, cue the next section; again: play it and fade back in', async () => {
  const { fake, controller, until, done } = await setup();
  try {
    fake.volumes.set(3, 0.7); // the First group's fader, set below 0 dB
    await controller.refreshTracks();
    await controller.start(controller.songs[0].id); // First, from the top
    fake.set.beats = 6;
    fake.pushPosition();
    await until(() => controller.position.beats === 6 && controller.position.playing);

    const t0 = Date.now();
    await controller.pressPanic();
    const took = Date.now() - t0;
    assert.ok(took >= 280, `the fade took ${took} ms`);
    assert.equal(fake.volumeOf(3).value, 0, 'the song\'s group is silent');
    assert.equal(fake.volumeOf(0).value, 0.85, 'the click was left alone');
    assert.equal(fake.volumeOf(6).value, 0.85, 'the other song\'s stems were left alone');
    assert.equal(fake.set.playing, false, 'Live stopped');
    assert.equal(fake.set.beats, 16, 'the next section (Chorus) is ready');
    assert.equal(fake.startMarker, 16, 'Live will play from there');
    assert.deepEqual(controller.snapshot().panic, { phase: 'stopped', resume: 'Chorus' });
    const levels = fake.calls.filter((c) => c.method === 'set_volume' && c.args.track === 3).map((c) => Number(c.args.value));
    assert.ok(levels.length >= 5, 'faded in steps, not cut');
    assert.ok(levels.every((v, i) => i === 0 || v <= levels[i - 1] + 1e-9), 'only ever down');

    await controller.pressPanic();
    assert.equal(fake.set.playing, true, 'playing again');
    assert.equal(fake.startMarker, 16, 'from the Chorus');
    assert.equal(fake.volumeOf(3).value, 0.7, 'back to the level from before, not 0 dB');
    assert.equal(controller.panicPhase, 'idle');
  } finally {
    done();
  }
});

test('after the fade it stays silent until PANIC is pressed again, even if Live\'s last "playing" report arrives late', async () => {
  const { fake, controller, until, done } = await setup();
  try {
    fake.lateReportAfterStop = true; // as real Live does now and then
    await controller.start(controller.songs[0].id);
    await until(() => controller.position.playing);
    await controller.pressPanic();
    assert.equal(controller.panicPhase, 'stopped');
    await new Promise((r) => setTimeout(r, 500)); // longer than a whole fade
    assert.equal(controller.panicPhase, 'stopped', 'still waiting for PANIC');
    assert.equal(fake.volumeOf(3).value, 0, 'still silent');
    assert.equal(fake.set.playing, false);
    await controller.pressPanic();
    assert.equal(fake.set.playing, true);
    assert.equal(fake.volumeOf(3).value, 0.85);
  } finally {
    done();
  }
});

test('PANIC pressed again while fading out: back up, still playing', async () => {
  const { fake, controller, until, done } = await setup();
  try {
    await controller.start(controller.songs[0].id);
    await until(() => controller.position.playing);
    controller.panicFadeMs = 600;
    const first = controller.pressPanic();
    await until(() => controller.panicPhase === 'fadingOut' && fake.volumeOf(3).value < 0.7);
    await controller.pressPanic(); // undo
    await first;
    assert.equal(controller.panicPhase, 'idle');
    assert.equal(fake.volumeOf(3).value, 0.85, 'back to where it was');
    assert.equal(fake.set.playing, true, 'never stopped');
  } finally {
    done();
  }
});

test('if Live is started another way while PANIC has it faded out, the levels come back', async () => {
  const { fake, controller, until, done } = await setup();
  try {
    await controller.start(controller.songs[0].id);
    await until(() => controller.position.playing);
    await controller.pressPanic();
    assert.equal(controller.panicPhase, 'stopped');
    assert.equal(fake.volumeOf(3).value, 0);
    await controller.play(); // Ablecon's ordinary Play button
    await until(() => controller.panicPhase === 'idle' && fake.volumeOf(3).value === 0.85);
    // And when Live itself is started (its space bar): Ablecon only hears that it's playing.
    await controller.pressPanic();
    assert.equal(controller.panicPhase, 'stopped');
    fake.set.playing = true;
    fake.pushPosition();
    await until(() => controller.panicPhase === 'idle' && fake.volumeOf(3).value === 0.85);
  } finally {
    done();
  }
});

test('Stop pressed during the fade finishes the panic: next section ready, levels remembered', async () => {
  const { fake, controller, until, done } = await setup();
  try {
    await controller.start(controller.songs[0].id);
    await until(() => controller.position.playing);
    controller.panicFadeMs = 2000;
    const press = controller.pressPanic();
    await until(() => controller.panicPhase === 'fadingOut' && fake.volumeOf(3).value < 0.8);
    // Live stopped some other way (Live's own Stop: Ablecon only hears about it).
    fake.set.playing = false;
    fake.pushPosition();
    await press;
    await until(() => controller.panicPhase === 'stopped');
    assert.equal(fake.set.beats, 16, 'Chorus ready');
    await controller.pressPanic();
    await until(() => controller.panicPhase === 'idle');
    assert.equal(fake.volumeOf(3).value, 0.85);
    assert.equal(fake.set.playing, true);
  } finally {
    done();
  }
});

test('PANIC while stopped does nothing but say so', async () => {
  const { fake, controller, done } = await setup();
  try {
    const notices: string[] = [];
    controller.on('notice', (n) => notices.push(n.text));
    await controller.pressPanic();
    assert.equal(controller.panicPhase, 'idle');
    assert.ok(notices.some((n) => /while Live is playing/.test(n)));
    assert.equal(fake.calls.filter((c) => c.method === 'set_volume').length, 0);
  } finally {
    done();
  }
});

test('Oh CRAP! is left as it was: resuming into the next song mutes nothing (the stopped-song muting of 1.20.0 is only for Stop)', async () => {
  const { fake, controller, until, done } = await setup();
  try {
    // First runs straight into Second, and First's Bass rings 8 beats into it.
    fake.set.cues = fake.set.cues.filter((c) => c.name !== '--');
    fake.set.tracks[4].clips[0].end = 48;
    fake.pushChanged('cues');
    await until(() => controller.songs.length === 2 && controller.songs[0].end === 40);
    await controller.start(controller.songs[0].id);
    fake.set.beats = 20; // in First's last section: Oh CRAP! gets Second ready
    fake.pushPosition();
    await until(() => controller.position.beats === 20 && controller.position.playing);
    await controller.pressPanic();
    assert.deepEqual(controller.snapshot().panic, { phase: 'stopped', resume: 'Second' });
    await controller.pressPanic();
    assert.equal(fake.set.playing, true);
    assert.equal(fake.set.beats, 40, 'Second plays');
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual([...(fake as unknown as { muted: Set<number> }).muted], [], 'nothing muted by Ablecon');
    assert.equal(controller.bleed, null);
    assert.equal(controller.panicPhase, 'idle');
  } finally {
    done();
  }
});

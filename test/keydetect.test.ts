// Hearing a song's key in its stems (src/keydetect.ts), with made-up chord progressions in known keys.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  RATE, chroma, isHarmonyTrack, keyCheck, keyFromChroma, keyFromStems, songStems, stemWeight, KeyDetector, type HeardKey,
} from '../src/keydetect.ts';
import { LiveClient } from '../src/liveClient.ts';
import { Controller } from '../src/controller.ts';
import type { AudioClipInfo, AudioTrackInfo } from '../src/waveform.ts';
import { FakeLive, demoSet } from './fakeLive.ts';

/** A chord progression as audio: each chord a few seconds, each note with a couple of overtones. */
export function progression(chords: number[][], secondsEach = 2, rate = RATE): Int16Array {
  const per = Math.round(secondsEach * rate);
  const out = new Int16Array(per * chords.length);
  chords.forEach((notes, ci) => {
    for (let i = 0; i < per; i++) {
      let v = 0;
      for (const midi of notes) {
        const f = 440 * 2 ** ((midi - 69) / 12);
        v += Math.sin((2 * Math.PI * f * i) / rate) + 0.4 * Math.sin((4 * Math.PI * f * i) / rate) + 0.2 * Math.sin((6 * Math.PI * f * i) / rate);
      }
      out[ci * per + i] = Math.round((v / (notes.length * 1.6)) * 12000);
    }
  });
  return out;
}

/** I–V–vi–IV in a major key (tonic as MIDI note), with the root in the bass. */
const popMajor = (t: number) => [[t - 12, t, t + 4, t + 7], [t - 5, t + 7, t + 11, t + 14], [t - 3, t + 9, t + 12, t + 16], [t - 7, t + 5, t + 9, t + 12], [t - 12, t, t + 4, t + 7]];
/** i–VI–III–VII in a minor key. */
const popMinor = (t: number) => [[t - 12, t, t + 3, t + 7], [t - 4, t + 8, t + 12, t + 15], [t - 9, t + 3, t + 7, t + 10], [t - 2, t + 10, t + 14, t + 17], [t - 12, t, t + 3, t + 7]];

async function hear(samples: Int16Array): Promise<HeardKey | null> {
  return keyFromStems([await chroma(samples, 0, samples.length)]);
}

test('the keys of the church\'s songs are heard: D, A and Bb major', async () => {
  for (const [tonic, name] of [[62, 'D'], [69, 'A'], [70, 'Bb']] as const) {
    const h = await hear(progression(popMajor(tonic)));
    assert.ok(h, name);
    assert.deepEqual(h!.key, { pitch: tonic % 12, minor: false }, `heard ${JSON.stringify(h!.key)} for ${name}`);
    assert.equal(h!.confirmed, true, `${name} is clear (${h!.confidence} vs ${h!.nextConfidence})`);
  }
});

test('a minor key is heard as minor, not as its relative major', async () => {
  const h = await hear(progression(popMinor(64))); // E minor
  assert.deepEqual(h!.key, { pitch: 4, minor: true });
});

test('the bass settles a close call between a key and its neighbour', async () => {
  // Guitars and keys only on the E and A chords: on their own that's barely A or E.
  const chords = await chroma(progression([[64, 68, 71], [69, 73, 76], [64, 68, 71], [69, 73, 76], [64, 68, 71]]), 0, Infinity);
  // The bass sits on A (the root of home), passing through E and D.
  const bass = await chroma(progression([[45], [45], [40], [45], [38], [45]]), 0, Infinity);
  const weighted = keyFromStems([chords, chords, bass], [1, 1, stemWeight('Bass')]);
  assert.deepEqual(weighted!.key, { pitch: 9, minor: false }, `heard ${JSON.stringify(weighted!.key)}`);
  assert.equal(stemWeight('Synth Bass'), 3);
  assert.equal(stemWeight('Keys 1'), 1);
});

test('silence tells nothing, and an unclear mix keeps the locator\'s key', async () => {
  assert.equal(await hear(new Int16Array(RATE * 4)), null);
  assert.equal(keyFromChroma(new Array(12).fill(0), 1), null);
  const flat = keyFromChroma(new Array(12).fill(1).map((x, i) => x + (i % 2) * 0.01), 3);
  assert.equal(flat!.confirmed, false, 'every note equally: no clear key');
});

test('only harmony stems are listened to, and only those that play for a good part of the song', () => {
  const sec = 'Sections';
  for (const n of ['Bass', 'AG', 'EG 1', 'Piano', 'Keys 2', 'Synth Pad', 'Strings', 'Organ', 'Dulcimer']) assert.ok(isHarmonyTrack({ name: n, parents: ['Center'] }, sec), n);
  for (const n of ['Drums', 'Drums (Live)', 'Perc', 'Loop 1', 'Synth Loop', 'Click Foundations', 'Guide', 'BGVS', 'Choir', 'Tenor', 'FX', 'Sections'])
    assert.ok(!isHarmonyTrack({ name: n, parents: [] }, sec), n);
  assert.ok(!isHarmonyTrack({ name: 'Keys', parents: ['Click & Guide'] }, sec));

  const clip = (start: number, end: number): AudioClipInfo => ({ name: 'c', start, end, file: '/a.wav', warping: true, startMarker: 0, endMarker: end - start, looping: false, loopStart: 0, loopEnd: 0, muted: false, warpMarkers: [] });
  const track = (name: string, clips: AudioClipInfo[]): AudioTrackInfo => ({ index: 0, name, parents: [], muted: false, clips });
  const song = { start: 100, end: 200 };
  const picked = songStems(song, [track('Bass', [clip(100, 200)]), track('Piano', [clip(0, 110)]), track('Keys', [clip(150, 230)])], sec);
  assert.deepEqual(picked.map((t) => t.name), ['Bass', 'Keys'], 'the previous song\'s piano tail (10%) is left out');
});

test('what the page is told: matches, differences, unclear and not yet', () => {
  const heard = (pitch: number, confirmed = true): HeardKey => ({ key: { pitch, minor: false }, confidence: 0.95, next: { pitch: (pitch + 7) % 12, minor: false }, nextConfidence: 0.6, confirmed, stems: 10 });
  assert.deepEqual(keyCheck(heard(9), { pitch: 7, minor: false }, true), { status: 'differs', heard: 'A', locator: 'G' });
  assert.deepEqual(keyCheck(heard(7), { pitch: 7, minor: false }, true), { status: 'match', heard: 'G', locator: 'G' });
  assert.deepEqual(keyCheck(heard(9), null, true), { status: 'differs', heard: 'A', locator: null });
  assert.deepEqual(keyCheck(heard(9, false), { pitch: 7, minor: false }, true), { status: 'unclear', heard: null, locator: 'G' });
  assert.deepEqual(keyCheck(undefined, { pitch: 7, minor: false }, false), { status: 'listening', heard: null, locator: 'G' });
  assert.deepEqual(keyCheck(null, null, true), { status: 'none', heard: null, locator: null });
});

// ---- the background listener ---------------------------------------------------------------

function stubLive(tracks: AudioTrackInfo[]) {
  return { connected: true, calls: 0, async call<T>(method: string): Promise<T> { assert.equal(method, 'audio_clips'); this.calls++; return { tracks } as T; } };
}

test('songs are listened to in the background, never while Live plays, and remembered', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ablecon-keys-'));
  const cacheFile = path.join(dir, 'keys.json');
  const audio = progression(popMajor(69), 1); // A major, 5 s
  const clip: AudioClipInfo = { name: 'bass', start: 0, end: 10, file: path.join(dir, 'bass.wav'), warping: true, startMarker: 0, endMarker: 10, looping: false, loopStart: 0, loopEnd: 10, muted: false, warpMarkers: [{ beat: 0, seconds: 0 }, { beat: 10, seconds: 5 }] };
  const live = stubLive([{ index: 0, name: 'Bass', parents: ['Song'], muted: false, clips: [clip] }]);
  let playing = true;
  let reads = 0;
  let ready = 0;
  const keys = new KeyDetector(live, cacheFile, () => ready++, () => playing, async () => { reads++; return audio; });
  keys.waitMs = 10;
  keys.update([{ id: 'song', start: 0, end: 10 }], 'Sections');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(reads, 0, 'nothing is read while Live plays');
  assert.equal(keys.get('song'), undefined);
  playing = false;
  const until = async (check: () => boolean) => { const end = Date.now() + 3000; while (!check()) { if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 10)); } };
  await until(() => keys.get('song') !== undefined);
  assert.deepEqual(keys.get('song')!.key, { pitch: 9, minor: false });
  assert.equal(ready, 1);
  assert.ok(JSON.parse(await readFile(cacheFile, 'utf8')), 'remembered on disk');

  // A new start (or another Ablecon) uses the saved answer without reading the audio again.
  let reads2 = 0;
  const again = new KeyDetector(live, cacheFile, () => {}, () => false, async () => { reads2++; return audio; });
  again.update([{ id: 'song', start: 0, end: 10 }], 'Sections');
  await until(() => again.get('song') !== undefined);
  assert.equal(reads2, 0);
  assert.deepEqual(again.get('song')!.key, { pitch: 9, minor: false });
});

test('an old Remote Script or unreadable stems just keep the locator\'s key', async () => {
  const old = { connected: true, call: async () => Promise.reject(new Error("unknown method 'audio_clips'")) };
  const keys = new KeyDetector(old, path.join(os.tmpdir(), 'unused-keys.json'), () => assert.fail('nothing heard'), () => false, async () => assert.fail('nothing read'));
  keys.update([{ id: 'song', start: 0, end: 10 }], 'Sections');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(keys.get('song'), undefined);
});

// ---- the setlist shows the heard key -------------------------------------------------------

test('a key heard clearly replaces the locator\'s in the setlist, and key changes count from it', async () => {
  const fake = new FakeLive(demoSet());
  fake.set.cues[0].name = '*First (G)';
  const port = await fake.start();
  const client = new LiveClient({ port, timeoutMs: 500, heartbeatMs: 60_000 });
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ablecon-keyrows-'));
  const controller = new Controller(client, path.join(dir, 's.json'));
  controller.scanSettleMs = 5;
  await controller.init();
  await client.start();
  try {
    const end = Date.now() + 3000;
    while (controller.snapshot().rows.length < 2) { if (Date.now() > end) throw new Error('timed out'); await new Promise((r) => setTimeout(r, 10)); }
    const first = () => controller.snapshot().rows.find((r) => r.name === 'First')!;
    assert.equal(first().originalKey, 'G');
    assert.equal(first().keyCheck!.status, 'listening');

    const heardA: HeardKey = { key: { pitch: 9, minor: false }, confidence: 0.95, next: { pitch: 4, minor: false }, nextConfidence: 0.6, confirmed: true, stems: 8 };
    const firstId = first().songId;
    controller.heardKey = (id) => (id === firstId ? heardA : undefined);
    assert.equal(first().originalKey, 'A', 'the stems say A, the locator says G: A is shown');
    assert.deepEqual(first().keyCheck, { status: 'differs', heard: 'A', locator: 'G' });
    await controller.setKey(first().songId, 2);
    assert.equal(first().playedKey, 'B', 'up a tone from A');

    controller.heardKey = (id) => (id === firstId ? { ...heardA, confirmed: false } : undefined);
    assert.equal(first().originalKey, 'G', 'not clear: the locator\'s key stays');
    assert.equal(first().keyCheck!.status, 'unclear');
  } finally {
    client.stop();
    fake.close();
  }
});

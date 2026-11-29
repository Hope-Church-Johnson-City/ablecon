// A song's key, heard in its stems, so a typo in a locator name doesn't show the wrong key.
//
// The harmony stems (bass, guitars, piano, keys, pads, strings: not drums, loops, click, guide or
// vocals) are read with macOS's afconvert, their notes are added up into the 12 pitch classes, and
// the result is compared with the Krumhansl-Kessler profiles of the 24 major and minor keys. The key
// heard is the key of the audio files, before any key change Ablecon makes (Ablecon moves clips by
// semitones from there). When the answer isn't clear, the locator's key is kept.
//
// Listening takes about 2 seconds a song, so it runs in the background, only while Live is stopped,
// and the answers are kept in a file so a set is only listened to once.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { keyName, transposeKey, type MusicalKey } from './keys.ts';
import { clipSecondsAt, wavSamples, type AudioTrackInfo } from './waveform.ts';

export const RATE = 11025; // samples a second read from each stem
const N = 4096; // analysis window (2.7 Hz per bin)
const HOP = 4096;

/** How sure the answer must be to be used instead of the locator. */
export const MIN_CONFIDENCE = 0.75;
export const MIN_LEAD = 0.1; // over the next most likely key
/** Bump when the way of listening changes, so saved answers are worked out again. */
export const METHOD = 2;

export interface HeardKey {
  key: MusicalKey;
  confidence: number; // correlation with the key's profile, -1..1
  next: MusicalKey; // the runner-up
  nextConfidence: number;
  confirmed: boolean; // clear enough to show instead of the locator's key
  stems: number; // how many stems were listened to
}

// ---- which stems carry the harmony --------------------------------------------------------------

const NOT_HARMONY = /drum|perc|kick|snare|hat|cymbal|tom|clap|shaker|loop|click|guide|count|cue|\bfx\b|sfx|vox|vocal|bgv|choir|tenor|alto|sop|lead vocal/i;

/** Tracks that tell the key: not drums, loops, effects, click, guide, vocals or the Sections track. */
export function isHarmonyTrack(t: Pick<AudioTrackInfo, 'name' | 'parents'>, sectionsTrack: string): boolean {
  if (NOT_HARMONY.test(t.name)) return false;
  if (t.parents.some((p) => /click|guide/i.test(p))) return false;
  return !(sectionsTrack.trim() && t.name.trim().toLowerCase() === sectionsTrack.trim().toLowerCase());
}

/**
 * The tracks to listen to for one song: harmony tracks that play for at least a quarter of it, so
 * the tail of the previous song's stems doesn't count.
 */
export function songStems(song: { start: number; end: number }, tracks: AudioTrackInfo[], sectionsTrack: string): AudioTrackInfo[] {
  const length = song.end - song.start;
  return tracks.filter((t) => {
    if (!isHarmonyTrack(t, sectionsTrack)) return false;
    const covered = t.clips.filter((c) => c.file).reduce((n, c) => n + Math.max(0, Math.min(c.end, song.end) - Math.max(c.start, song.start)), 0);
    return covered >= length * 0.25;
  });
}

// ---- notes → key -------------------------------------------------------------------------------

function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    const half = len / 2;
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k;
        const b = a + half;
        const xr = re[b] * cr - im[b] * ci;
        const xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
        const t = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = t;
      }
    }
  }
}

const HANN = Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
/** The pitch class (0 = C) of each frequency bin from A1 (55 Hz) to about B6; -1 outside. */
const BIN_CLASS = Int32Array.from({ length: N / 2 }, (_, k) => {
  const f = (k * RATE) / N;
  if (f < 55 || f > 2000) return -1;
  return (((Math.round(69 + 12 * Math.log2(f / 440)) % 12) + 12) % 12);
});

const pause = () => new Promise<void>((r) => setImmediate(r));

/**
 * How much of each of the 12 notes sounds in samples [from, to) of mono audio at RATE. Every
 * moment with sound counts the same. Yields to other work every few windows, so Ablecon stays
 * quick to answer while it listens.
 */
export async function chroma(samples: Int16Array, from: number, to: number): Promise<Float64Array> {
  const out = new Float64Array(12);
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const end = Math.min(samples.length, to);
  let windows = 0;
  for (let start = Math.max(0, from); start + N <= end; start += HOP) {
    if (++windows % 32 === 0) await pause();
    let energy = 0;
    for (let i = 0; i < N; i++) {
      const v = samples[start + i] / 32768;
      re[i] = v * HANN[i];
      im[i] = 0;
      energy += v * v;
    }
    if (energy / N < 1e-6) continue; // silence
    fft(re, im);
    const frame = new Float64Array(12);
    for (let k = 1; k < N / 2; k++) {
      const c = BIN_CLASS[k];
      if (c >= 0) frame[c] += Math.hypot(re[k], im[k]);
    }
    const sum = frame.reduce((a, b) => a + b, 0) || 1;
    for (let c = 0; c < 12; c++) out[c] += frame[c] / sum;
  }
  return out;
}

// Krumhansl-Kessler key profiles, starting on the tonic (C major / C minor).
const MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

function correlation(a: number[], b: number[]): number {
  const ma = a.reduce((x, y) => x + y, 0) / a.length;
  const mb = b.reduce((x, y) => x + y, 0) / b.length;
  let n = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < a.length; i++) {
    n += (a[i] - ma) * (b[i] - mb);
    da += (a[i] - ma) ** 2;
    db += (b[i] - mb) ** 2;
  }
  return da && db ? n / Math.sqrt(da * db) : 0;
}

/** The key whose profile best matches the notes, how well, and the runner-up. */
export function keyFromChroma(notes: ArrayLike<number>, stems: number): HeardKey | null {
  if (!Array.from(notes).some((x) => x > 0)) return null;
  const ranked: Array<{ key: MusicalKey; r: number }> = [];
  for (let p = 0; p < 12; p++) {
    const rotated = Array.from({ length: 12 }, (_, i) => notes[(i + p) % 12]);
    ranked.push({ key: { pitch: p, minor: false }, r: correlation(rotated, MAJOR) });
    ranked.push({ key: { pitch: p, minor: true }, r: correlation(rotated, MINOR) });
  }
  ranked.sort((a, b) => b.r - a.r);
  const [best, next] = ranked;
  const round = (x: number) => Math.round(x * 1000) / 1000;
  return {
    key: best.key,
    confidence: round(best.r),
    next: next.key,
    nextConfidence: round(next.r),
    confirmed: best.r >= MIN_CONFIDENCE && best.r - next.r >= MIN_LEAD,
    stems,
  };
}

/**
 * How much a stem counts. Bass parts mostly play the chords' roots and come home to the tonic, so
 * they settle close calls between a key and its neighbour (A or E): on Jeremy's set this turned
 * "Center" from E (0.87 vs A 0.86) into A (0.90 vs E 0.81), and left the other songs as they were.
 */
export function stemWeight(name: string): number {
  return /bass/i.test(name) ? 3 : 1;
}

/** Add up a song's stems (each counts the same, the bass more; see stemWeight) and name the key. */
export function keyFromStems(stems: Float64Array[], weights: number[] = []): HeardKey | null {
  const total = new Float64Array(12);
  let used = 0;
  stems.forEach((s, i) => {
    const sum = s.reduce((a, b) => a + b, 0);
    if (sum <= 0) return;
    const w = weights[i] ?? 1;
    for (let c = 0; c < 12; c++) total[c] += (s[c] / sum) * w;
    used++;
  });
  return used ? keyFromChroma(total, used) : null;
}

/** What the page shows about a song's key. */
export interface KeyCheck {
  status: 'match' | 'differs' | 'unclear' | 'listening' | 'none';
  heard: string | null; // e.g. "A", when heard clearly
  locator: string | null; // the key in the locator name
  played?: boolean; // the locator names the key the song plays in after Ablecon's key change
}

/**
 * The heard key against the locator's. A locator may name the key the stems were recorded in, or the
 * key the song plays in after the key change set in Ablecon (`semitones`): either agrees.
 */
export function keyCheck(heard: HeardKey | null | undefined, locator: MusicalKey | null, listened: boolean, semitones: number | null = null): KeyCheck {
  const loc = locator ? keyName(locator) : null;
  if (!heard) return { status: listened ? 'none' : 'listening', heard: null, locator: loc };
  if (!heard.confirmed) return { status: 'unclear', heard: null, locator: loc };
  const is = (k: MusicalKey) => !!locator && locator.pitch === k.pitch && locator.minor === k.minor;
  if (is(heard.key)) return { status: 'match', heard: keyName(heard.key), locator: loc };
  if (semitones && is(transposeKey(heard.key, semitones))) return { status: 'match', heard: keyName(heard.key), locator: loc, played: true };
  return { status: 'differs', heard: keyName(heard.key), locator: loc };
}

// ---- reading the audio -----------------------------------------------------------------------------

function run(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} failed: ${err.trim() || code}`))));
  });
}

/** A stem as mono 16-bit samples at RATE (afconvert reads .m4a, .wav, .aif and .mp3). */
export async function readStem(file: string): Promise<Int16Array> {
  const tmp = path.join(os.tmpdir(), `ablecon-key-${process.pid}-${createHash('sha1').update(file).digest('hex').slice(0, 12)}.wav`);
  try {
    await run('/usr/bin/afconvert', ['-f', 'WAVE', '-d', `LEI16@${RATE}`, '-c', '1', file, tmp]);
    return wavSamples(await fs.readFile(tmp));
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

// ---- the songs of the open set ----------------------------------------------------------------------

interface KeyLink {
  connected: boolean;
  call<T = unknown>(method: string, args?: Record<string, unknown>): Promise<T>;
}

export interface KeySong {
  id: string;
  start: number;
  end: number;
}

/**
 * Keeps a heard key for every song of the open set. `update` is cheap; the listening happens one
 * song at a time in the background, and waits while Live is playing.
 */
export class KeyDetector {
  private heard = new Map<string, HeardKey | null>(); // null: listened, nothing to hear
  private cache: Record<string, HeardKey | null> | null = null;
  private running = false;
  private wanted: { songs: KeySong[]; sectionsTrack: string } | null = null;
  private readonly live: KeyLink;
  private readonly cacheFile: string;
  private readonly onReady: () => void;
  private readonly isPlaying: () => boolean;
  private readonly read: (file: string) => Promise<Int16Array>;
  waitMs = 2000; // how often to look again while Live plays

  constructor(live: KeyLink, cacheFile: string, onReady: () => void, isPlaying: () => boolean, read = readStem) {
    this.live = live;
    this.cacheFile = cacheFile;
    this.onReady = onReady;
    this.isPlaying = isPlaying;
    this.read = read;
  }

  /** The key heard in a song (undefined: not listened to yet; null: nothing to hear). */
  get(songId: string): HeardKey | null | undefined {
    return this.heard.has(songId) ? this.heard.get(songId) : undefined;
  }

  update(songs: KeySong[], sectionsTrack: string): void {
    this.wanted = { songs, sectionsTrack };
    if (!this.running) void this.work();
  }

  private async loadCache(): Promise<Record<string, HeardKey | null>> {
    if (!this.cache) {
      try {
        this.cache = JSON.parse(await fs.readFile(this.cacheFile, 'utf8'));
      } catch {
        this.cache = {};
      }
    }
    return this.cache!;
  }

  private async saveCache(): Promise<void> {
    const entries = Object.entries(this.cache ?? {});
    const kept = Object.fromEntries(entries.slice(-500)); // the newest answers
    try {
      await fs.mkdir(path.dirname(this.cacheFile), { recursive: true });
      await fs.writeFile(this.cacheFile, JSON.stringify(kept));
    } catch {
      // not being able to remember just means listening again next time
    }
  }

  private async work(): Promise<void> {
    this.running = true;
    try {
      while (this.wanted) {
        const { songs, sectionsTrack } = this.wanted;
        this.wanted = null;
        for (const id of [...this.heard.keys()]) if (!songs.some((s) => s.id === id)) this.heard.delete(id);
        for (const song of songs) {
          if (this.wanted || !this.live.connected) break;
          try {
            await this.listen(song, sectionsTrack);
          } catch {
            // an old Remote Script, or audio that can't be read: keep the locator's key
          }
        }
      }
    } finally {
      this.running = false;
    }
  }

  private async listen(song: KeySong, sectionsTrack: string): Promise<void> {
    const { tracks } = await this.live.call<{ tracks: AudioTrackInfo[] }>('audio_clips', { start: song.start, end: song.end });
    const stems = songStems(song, tracks, sectionsTrack);
    // A replaced stem file (new size or date) is listened to again.
    const files = [...new Set(stems.flatMap((t) => t.clips.map((c) => c.file).filter((f): f is string => !!f)))];
    const stamps = await Promise.all(files.map((f) => fs.stat(f).then((s) => `${f}|${s.size}|${s.mtimeMs}`, () => `${f}|missing`)));
    const version = createHash('sha1')
      .update(JSON.stringify([METHOD, song.start, song.end, stamps, stems.map((t) => t.clips.map((c) => [c.file, c.start, c.end, c.startMarker, c.warpMarkers]))]))
      .digest('hex');
    const cache = await this.loadCache();
    if (version in cache) {
      this.store(song.id, cache[version]);
      return;
    }
    // Listening uses the processor: never while Live plays.
    while (this.isPlaying()) {
      if (this.wanted) return;
      await new Promise((r) => setTimeout(r, this.waitMs));
    }
    const notes: Float64Array[] = [];
    const weights: number[] = [];
    for (const t of stems) {
      const stem = new Float64Array(12);
      for (const c of t.clips) {
        if (!c.file) continue;
        const from = Math.max(c.start, song.start);
        const to = Math.min(c.end, song.end);
        const a = clipSecondsAt(c, from, 120);
        const b = clipSecondsAt(c, to, 120);
        if (a === null || b === null || b <= a) continue;
        let samples: Int16Array;
        try {
          samples = await this.read(c.file);
        } catch {
          continue; // missing or unreadable file
        }
        const part = await chroma(samples, Math.floor(a * RATE), Math.ceil(b * RATE));
        for (let p = 0; p < 12; p++) stem[p] += part[p];
      }
      notes.push(stem);
      weights.push(stemWeight(t.name));
      // Live started: stop, wait for it to stop again, and listen to this song from the beginning.
      if (this.isPlaying()) return this.listen(song, sectionsTrack);
    }
    const heard = keyFromStems(notes, weights);
    cache[version] = heard;
    await this.saveCache();
    this.store(song.id, heard);
  }

  private store(songId: string, heard: HeardKey | null): void {
    const before = JSON.stringify(this.heard.get(songId));
    this.heard.set(songId, heard);
    if (JSON.stringify(heard) !== before) this.onReady();
  }
}

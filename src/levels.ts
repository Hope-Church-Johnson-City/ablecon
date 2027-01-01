// Song levels: Ablecon's version of Jeremy's set_levels.py (Claude Tools on his MultiTracks drive).
// Sets a prepped song session's instrument clip gains so the Main peaks at -6 dB:
//  - measured on the Main mix of the instrument tracks that are ON (Guide and click are never measured
//    or changed); loudest point = sample peak;
//  - one even clip-gain change on every instrument clip (ON and OFF tracks), so the loudest point hits
//    the target and the song keeps its original mix (Jeremy, 1.30.0). The script also turned "loud
//    parts" down on their own, which changed the mix; Ablecon did too until 1.30.0.
// The script read every stem into memory; this reads them in chunks, so a whole song never is. WAVs
// (16 and 24-bit) are read directly; anything else is decoded by macOS's afconvert (to 44.1 kHz stereo,
// as the script did with ffmpeg).

import { spawn } from 'node:child_process';
import { promises as fs, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { find, iter, parseXml, pyRepr, serializeXml, setValue, value, type XmlElement } from './xmltree.ts';
import { pyRound } from './songprep.ts';
import { downloads } from './songmatch.ts';

const SKIP = new Set(['guide', 'click track']);
const CHUNK = 1 << 16; // frames read at a time
const SILENT = -90; // dB: nothing heard

const pk = (peak: number) => 20 * Math.log10(peak + 1e-12);
/** Python's round(x, 1). */
const round1 = (x: number) => pyRound(x * 10) / 10;

// ---- reading stems in chunks ---------------------------------------------------------------------

interface Reader {
  frames: number;
  /** The next `n` frames as stereo floats (interleaved), scaled. */
  read(n: number): Promise<Float32Array>;
  close(): Promise<void>;
}

async function run(cmd: string, args: string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} failed: ${err.trim() || code}`))));
  });
}

/** A WAV file's format and where its samples are; null when it isn't 16 or 24-bit PCM. */
async function wavLayout(file: string, float = false) {
  const fh = await fs.open(file, 'r');
  try {
    const head = Buffer.alloc(1 << 16);
    const { bytesRead } = await fh.read(head, 0, head.length, 0);
    if (head.toString('latin1', 0, 4) !== 'RIFF' || head.toString('latin1', 8, 12) !== 'WAVE') return null;
    let i = 12;
    let fmt = 0;
    let ch = 0;
    let bits = 0;
    let sub = 0;
    while (i < bytesRead - 8) {
      const id = head.toString('latin1', i, i + 4);
      const sz = head.readUInt32LE(i + 4);
      if (id === 'fmt ') {
        fmt = head.readUInt16LE(i + 8);
        ch = head.readUInt16LE(i + 10);
        bits = head.readUInt16LE(i + 22);
        if (fmt === 0xfffe && sz >= 40) sub = head.readUInt16LE(i + 32);
      }
      if (id === 'data') {
        // As the script read them: PCM (plain or "extensible") 16 or 24-bit; 32-bit float only for the
        // files afconvert made for us (`float`).
        const pcm = fmt === 1 || (fmt === 0xfffe && sub === 1);
        const ok = float ? (fmt === 3 || (fmt === 0xfffe && sub === 3)) && bits === 32 : pcm && (bits === 16 || bits === 24);
        if (!ok || ch < 1 || ch > 2) return null;
        const size = sz === 0xffffffff ? (await fh.stat()).size - (i + 8) : sz;
        return { offset: i + 8, ch, bytes: bits / 8, float, frames: Math.floor(size / (ch * (bits / 8))) };
      }
      i += 8 + sz + (sz & 1);
    }
    return null;
  } finally {
    await fh.close();
  }
}

async function openStem(file: string, gain: number): Promise<Reader> {
  let layout = await wavLayout(file);
  let temp: string | null = null;
  if (!layout) {
    // Not a 16/24-bit WAV (.m4a, .mp3, float WAV …): decode to 44.1 kHz stereo float, as ffmpeg did for the script.
    temp = path.join(os.tmpdir(), `ablecon-levels-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.wav`);
    await run('afconvert', ['-f', 'WAVE', '-d', 'LEF32@44100', '-c', '2', file, temp]);
    layout = await wavLayout(temp, true);
    if (!layout) throw new Error(`couldn't read ${path.basename(file)}`);
  }
  const { offset, ch, bytes, frames, float } = layout;
  const fh = await fs.open(temp ?? file, 'r');
  let pos = 0;
  return {
    frames,
    async read(n: number) {
      const want = Math.min(n, frames - pos);
      const buf = Buffer.alloc(want * ch * bytes);
      await fh.read(buf, 0, buf.length, offset + pos * ch * bytes);
      pos += want;
      const out = new Float32Array(want * 2);
      for (let f = 0; f < want; f++) {
        for (let c = 0; c < 2; c++) {
          const at = (f * ch + (ch === 1 ? 0 : c)) * bytes;
          const x = float ? buf.readFloatLE(at) : bytes === 2 ? buf.readInt16LE(at) / 32768 : buf.readIntLE(at, 3) / 8388608;
          out[f * 2 + c] = x * gain;
        }
      }
      return out;
    },
    async close() {
      await fh.close();
      if (temp) await fs.rm(temp, { force: true });
    },
  };
}

// ---- measuring -------------------------------------------------------------------------------------

interface TrackAudio {
  name: string;
  clips: Array<{ file: string; gain: number }>;
}

/**
 * Streams every ON track (each the sum of its clips) chunk by chunk and calls `each` with the tracks'
 * samples, up to the shortest one (as the script cut them).
 */
async function stream(tracks: TrackAudio[], each: (chunk: Float64Array[], n: number) => void, progress?: (fraction: number) => void): Promise<number> {
  const readers = await Promise.all(tracks.map((t) => Promise.all(t.clips.map((c) => openStem(c.file, c.gain)))));
  try {
    const length = Math.min(...readers.map((rs) => Math.min(...rs.map((r) => r.frames))));
    for (let done = 0; done < length; done += CHUNK) {
      const n = Math.min(CHUNK, length - done);
      const chunk = await Promise.all(readers.map(async (rs) => {
        const parts = await Promise.all(rs.map((r) => r.read(n)));
        const sum = new Float64Array(n * 2);
        for (const p of parts) for (let i = 0; i < sum.length; i++) sum[i] += p[i];
        return sum;
      }));
      each(chunk, n);
      progress?.((done + n) / length);
    }
    return length;
  } finally {
    await Promise.all(readers.flat().map((r) => r.close()));
  }
}

export interface LevelPlan {
  measured: string[]; // the ON instrument tracks measured
  peak: number; // the Main's loudest point now (dB)
  gains: Record<string, number>; // dB per instrument track (ON and OFF): the same on all of them
  final: number; // the Main's loudest point after (dB)
}

const nameOf = (t: XmlElement) => value(t, 'Name/EffectiveName');

/** Works out the clip-gain changes for a song session (its XML, and the folder its stems are relative to). */
export async function planLevels(xml: string, songDir: string, target = -6, progress?: (fraction: number) => void): Promise<LevelPlan> {
  const root = parseXml(xml);
  const tracks = find(root, 'LiveSet/Tracks')!.children.filter((t) => t.tag === 'AudioTrack' && !SKIP.has(nameOf(t).toLowerCase()));
  const on: TrackAudio[] = [];
  for (const t of tracks) {
    if (value(t, 'DeviceChain/Mixer/Speaker/Manual') !== 'true') continue;
    const vol = Number(value(t, 'DeviceChain/Mixer/Volume/Manual'));
    const clips: TrackAudio['clips'] = [];
    for (const c of iter(t, 'AudioClip')) {
      const dis = find(c, 'Disabled');
      if (dis && dis.attrs.some(([k, v]) => k === 'Value' && v === 'true')) continue;
      const file = path.join(songDir, value(c, 'SampleRef/FileRef/RelativePath'));
      if (!existsSync(file)) throw new Error(`a stem isn't there: ${path.relative(songDir, file)}`);
      clips.push({ file, gain: Number(value(c, 'SampleVolume')) * vol });
    }
    if (clips.length) on.push({ name: nameOf(t), clips });
  }
  if (!on.length) throw new Error('no instrument track is ON: nothing to measure');

  // The script cut every track to the shortest clip. One change: a clip far shorter than the stems (a
  // stray few-second recording on a track that's ON) would mean measuring only its first seconds, so
  // Ablecon stops and says which one instead.
  const lengths = await clipFrames(on);
  const longest = Math.max(...lengths.map((l) => l.frames));
  const shortest = lengths.reduce((a, b) => (b.frames < a.frames ? b : a));
  if (shortest.frames < longest / 2) {
    throw new Error(`${shortest.track}'s clip ${path.basename(shortest.file)} is much shorter than the stems (${Math.round(shortest.frames / 44100)} s of ${Math.round(longest / 44100)} s): the song would be measured only that far. Turn that track off or take the clip out in Ableton, then check again.`);
  }

  // The whole Main's peak.
  let fullPeak = 0;
  await stream(on, (chunk, n) => {
    for (let i = 0; i < n * 2; i++) {
      let full = 0;
      for (const x of chunk) full += x[i];
      const a = Math.abs(full);
      if (a > fullPeak) fullPeak = a;
    }
  }, progress);
  const P = pk(fullPeak);
  // Silence would be "turned up" by some 230 dB (the script did it): nothing to measure, nothing changed.
  if (P < SILENT) throw new Error('nothing is heard on the tracks that are ON');

  // The same change on every track, so the mix stays as it was; at or just under the target.
  let g = Math.floor((target - P) * 10 + 1e-9) / 10;
  if (P + g > target + 0.005) g -= 0.1;
  g = round1(g);
  return { measured: on.map((t) => t.name), peak: P, gains: Object.fromEntries(tracks.map((t) => [nameOf(t), g])), final: P + g };
}

async function clipFrames(tracks: TrackAudio[]): Promise<Array<{ track: string; file: string; frames: number }>> {
  const out = [];
  for (const t of tracks) {
    for (const c of t.clips) {
      const r = await openStem(c.file, 1);
      out.push({ track: t.name, file: c.file, frames: r.frames });
      await r.close();
    }
  }
  return out;
}

/** The session with the clip-gain changes applied (every clip of each instrument track, ON and OFF). */
export function applyLevels(xml: string, gains: Record<string, number>): string {
  const root = parseXml(xml);
  for (const t of find(root, 'LiveSet/Tracks')!.children) {
    if (t.tag !== 'AudioTrack' || SKIP.has(nameOf(t).toLowerCase())) continue;
    const g = gains[nameOf(t)];
    if (g === undefined) continue;
    const f = 10 ** (g / 20);
    for (const c of iter(t, 'AudioClip')) setValue(c, 'SampleVolume', pyRepr(Number(value(c, 'SampleVolume')) * f));
  }
  return serializeXml(root);
}

/** "Sunday 12 06 26 [2026-11-30 181502].als": Live's own backup naming, in the session's Backup folder. */
function backupPath(file: string, now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())} ${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  return path.join(path.dirname(file), 'Backup', `${path.basename(file, '.als')} [${stamp}].als`);
}

/** Sets a song session's levels: keeps a backup in its Backup folder, then saves it. */
export async function setLevels(file: string, target = -6): Promise<LevelPlan & { backup: string }> {
  const original = await fs.readFile(file);
  const xml = gunzipSync(original).toString('utf8');
  const plan = await planLevels(xml, path.dirname(file), target);
  const backup = backupPath(file);
  await fs.mkdir(path.dirname(backup), { recursive: true });
  await fs.writeFile(backup, original, { flag: 'wx' });
  const tmp = `${file}.ablecon-tmp`;
  await fs.writeFile(tmp, gzipSync(Buffer.from(applyLevels(xml, plan.gains), 'utf8')));
  await fs.rename(tmp, file);
  return { ...plan, backup };
}

/** The changes for a song session file, measured but not made. */
export async function planSessionLevels(file: string, target = -6): Promise<LevelPlan> {
  return planLevels(gunzipSync(await fs.readFile(file)).toString('utf8'), path.dirname(file), target);
}

export interface LevelSession {
  song: string;
  folder: string;
  file: string;
  name: string;
}

/** Every prepped song session on the MultiTracks drive (all of a download's sessions, newest first). */
export async function levelSessions(root: string): Promise<LevelSession[]> {
  return (await downloads(root)).flatMap((d) => d.sessions.map((file) => ({ song: d.song, folder: d.folder, file, name: path.basename(file, '.als') })))
    .sort((a, b) => a.song.localeCompare(b.song) || a.name.localeCompare(b.name));
}

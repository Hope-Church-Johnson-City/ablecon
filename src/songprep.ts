// Prep a MultiTracks song the Hope Church way: Ablecon's version of Jeremy's prep_session.py (Claude
// Tools on his MultiTracks drive; "HOPE MULTITRACKS WORKFLOW.md" has the rules). It builds the song
// session from a reference prepped session:
//   - the MultiTracks stems as audio tracks (Guide's track as the model), named, coloured, warped,
//     ON or OFF by name (the band plays drums, bass, AG, piano, keys group, vocals live);
//   - the Sections MIDI track: one empty clip per locator, named after it;
//   - Click Foundations: C3 accent, C#3 other clicks, from 0 to the Ending marker (82 bpm or slower:
//     eighths with an accent every 2 beats; 85 or faster: quarters, accent on 1; 6/8: eighths, accent
//     every dotted quarter);
//   - the song's tempo map (with warp markers at every change so the stems stay in time) and meter;
//   - the song's locators; the click sounds pointing at the song's own Samples folder.
// It stops on what it doesn't know (meters other than 4/4 and 6/8, pre-warped clips with tempo
// changes), as the script did, except that it takes 6/8 with bars of 3/8. Numbers are written the way Python wrote them, so the result matches
// the script's (see test/songprep.test.ts).

import { promises as fs, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  attr, clone, find, findAll, iter, parseXml, pyG, pyRepr, remove, serializeXml, setAttr, setValue, subElement, value,
  type XmlElement,
} from './xmltree.ts';

/** Tracks the band plays live: OFF in a prepped song (prep_session.py's OFF_RE). */
export const OFF_RE = /^(drums( \(live\))?|drums \d|bass( \d)?|synth bass( \d)?|ag( \d)?|ag group|keys group|electric piano|piano( \d)?|bgvs( \d)?( fx)?( \d)?|choir( \d)?|vox fx( \d)?|vox chop( \d)?|alto( \d)?|tenor( \d)?|soprano( \d)?|baritone( \d)?)$/i;

export function colorFor(name: string): number {
  const n = name.toLowerCase();
  if (n === 'guide') return 13;
  const starts = (...p: string[]) => p.some((x) => n.startsWith(x));
  if (starts('drums', 'perc', 'loop', 'toms', 'claps', 'shaker', 'tamb', 'sus cym', 'aux drums')) return 14;
  if (starts('bass', 'synth bass')) return 2;
  if (starts('ag', 'eg')) return 9;
  if (starts('bgvs', 'choir', 'vox', 'alto', 'tenor', 'soprano', 'baritone', 'oohs')) return 17;
  return 19; // keys / piano / synth / strings / fx
}

/** Something the prep doesn't know how to do: "needs a manual look". */
export class PrepStop extends Error {}

/** Python's round(): halves to the even neighbour. */
export function pyRound(x: number): number {
  const f = Math.floor(x);
  const d = x - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

/** A WAV file's sample rate and length in frames (from its first 64 KB, as the script read it). */
export async function wavInfo(file: string): Promise<{ sr: number; frames: number }> {
  const fh = await fs.open(file, 'r');
  const d = Buffer.alloc(1 << 16);
  let n: number;
  try {
    ({ bytesRead: n } = await fh.read(d, 0, d.length, 0));
  } finally {
    await fh.close();
  }
  let sr = 0;
  let ch = 0;
  let bits = 0;
  let size: number | null = null;
  let i = 12;
  while (i < n - 8) {
    const id = d.toString('latin1', i, i + 4);
    const sz = d.readUInt32LE(i + 4);
    if (id === 'fmt ') {
      ch = d.readUInt16LE(i + 10);
      sr = d.readUInt32LE(i + 12);
      bits = d.readUInt16LE(i + 22);
    }
    if (id === 'data') {
      size = sz;
      break;
    }
    i += 8 + sz + (sz & 1);
  }
  if (!ch || !bits) {
    throw new PrepStop(/\.m4a$/i.test(file)
      ? `STOP: MultiTracks sent .m4a stems (${path.basename(file)}), not WAVs - needs a manual look (consolidate them to WAV in Live, as for King Of Kings)`
      : `STOP: ${path.basename(file)} isn't a WAV file Ablecon can read - needs a manual look`);
  }
  if (size === null || size === 0xffffffff) size = statSync(file).size - (i + 8);
  return { sr, frames: Math.floor(size / ((ch * bits) / 8)) };
}

const nameOf = (t: XmlElement) => value(t, 'Name/EffectiveName');
const first = (e: XmlElement, tag: string) => {
  const x = iter(e, tag).next().value;
  if (!x) throw new Error(`no ${tag} in ${e.tag}`);
  return x;
};
const events = (e: XmlElement) => [...iter(e)].filter((x) => x.tag.endsWith('Event'));
/** ElementTree's clear(): no children, attributes or text. */
const clear = (e: XmlElement) => {
  e.children = [];
  e.attrs = [];
  e.text = '';
};
/** saxutils.escape(s, {'"': '&quot;'}) */
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export interface PrepResult {
  xml: string;
  tempo: number;
  tempoChanges: number; // changes after the start (> 0: "Take Tempo")
  meter: [number, number];
  lengthBeats: number;
  click: 'eighths' | 'quarters';
  clickUntil: number;
  sections: string[];
  tracks: Array<{ name: string; on: boolean; file: string; sampleRate: number }>;
}

/**
 * Builds the prepped session for the MultiTracks song in `songDir` from the reference prepped session
 * `refAls` (the song folders as this Mac sees them; paths written into the set are these).
 */
export async function prepSession(refAls: string, songDir: string): Promise<PrepResult> {
  const song = songDir.replace(/\/+$/, '');
  const deviceSong = song;
  const refDeviceSong = path.dirname(path.resolve(refAls));
  const readSet = async (file: string, what: string) => {
    try {
      const root = parseXml(gunzipSync(await fs.readFile(file)).toString('utf8'));
      if (!find(root, 'LiveSet')) throw new Error('no LiveSet');
      return root;
    } catch {
      throw new PrepStop(`STOP: ${what} isn't a Live set Ablecon can read - needs a manual look`);
    }
  };
  const src = find(await readSet(path.join(song, 'MultiTrack.als'), `MultiTrack.als in ${path.basename(song)}`), 'LiveSet')!;
  const refRoot = await readSet(refAls, `the reference song session (${path.basename(refAls)})`);
  const ref = find(refRoot, 'LiveSet')!;

  // ---- song facts from the MultiTracks file
  const mt = find(src, 'MasterTrack') ?? find(src, 'MainTrack');
  if (!mt) throw new PrepStop('STOP: the MultiTracks set has no main track');
  const tev = events(first(mt, 'Tempo')).map((x) => [Number(attr(x, 'Time')), Number(attr(x, 'Value'))] as [number, number]);
  const tempo = tev[0][1];
  const pts: Array<[number, number]> = [[0, tempo], ...tev.slice(1).map(([t, v]) => [Math.max(0, t), v] as [number, number])];
  const segSecs = (b0: number, v0: number, b1: number, v1: number) => {
    if (b1 <= b0) return 0;
    if (Math.abs(v1 - v0) < 1e-9) return ((b1 - b0) * 60) / v0;
    const k = (v1 - v0) / (b1 - b0);
    return (60 / k) * Math.log(v1 / v0);
  };
  const beatToSec = (b: number) => {
    let s = 0;
    const next = [...pts.slice(1), [1e12, pts[pts.length - 1][1]] as [number, number]];
    for (let i = 0; i < pts.length; i++) {
      const [b0, v0] = pts[i];
      const [b1, v1] = next[i];
      if (b <= b0) break;
      const e = Math.min(b, b1);
      const ve = b1 < 1e12 && b1 > b0 ? v0 + ((v1 - v0) * (e - b0)) / (b1 - b0) : v0;
      s += segSecs(b0, v0, e, ve);
    }
    return s;
  };
  const secToBeat = (sec: number) => {
    let lo = 0;
    let hi = 1e5;
    for (let i = 0; i < 200; i++) {
      const mid = (lo + hi) / 2;
      if (beatToSec(mid) < sec) lo = mid;
      else hi = mid;
    }
    return (lo + hi) / 2;
  };
  const tsEvents = events(first(mt, 'TimeSignature')).map((x) => [attr(x, 'Time')!, attr(x, 'Value')!] as [string, string]);
  const tsDec = (v: string): [number, number] => {
    const n = Math.trunc(Number(v));
    return [(n % 99) + 1, 2 ** Math.floor(n / 99)];
  };
  const tsd = tsEvents.map(([t, v]) => [Math.max(0, Number(t)), ...tsDec(v)] as [number, number, number]);
  const meter: [number, number] = [tsd[0][1], tsd[0][2]];
  const show = () => `[${tsd.map((x) => `(${pyRepr(x[0])}, ${x[1]}, ${x[2]})`).join(', ')}]`;
  if (meter[0] === 6 && meter[1] === 8) {
    // Shorter and longer bars of whole dotted quarters (3/8, 9/8, 12/8) are fine: the click's accents carry straight
    // through them. The script stopped here; this doesn't (Death Was Arrested: 17 bars of 3/8).
    if (tsd.some((x) => x[1] % 3 !== 0 || x[2] !== 8)) throw new PrepStop(`STOP: 6/8 song with meter changes ${show()} - needs a manual look`);
  } else if (!(meter[0] === 4 && meter[1] === 4) || tsd.some((x) => x[2] !== 4)) {
    throw new PrepStop(`STOP: song is not in 4/4 or 6/8 ${show()} - needs a manual look`);
  }
  const barStarts = (end: number) => {
    const out: number[] = [];
    let b = 0;
    let i = 0;
    while (b < end - 1e-9) {
      while (i + 1 < tsd.length && tsd[i + 1][0] <= b + 1e-9) i++;
      out.push(b);
      b += (tsd[i][1] * 4) / tsd[i][2];
    }
    return out;
  };
  const locs = findAll(src, 'Locators/Locators/Locator')
    .map((l) => [Number(value(l, 'Time')), value(l, 'Name')] as [number, string])
    .sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const atracks = find(src, 'Tracks')!.children.filter((t) => t.tag === 'AudioTrack' && nameOf(t) !== 'Click Track');
  if (!atracks.length) throw new PrepStop('STOP: the MultiTracks set has no stems');
  const clip0 = first(atracks[0], 'AudioClip');
  const isWarped = value(clip0, 'IsWarped') === 'true';
  const secs = Number(value(clip0, 'CurrentEnd'));
  if (isWarped && tev.length > 1) throw new PrepStop('STOP: pre-warped clips with tempo changes - needs a manual look');
  const L = isWarped ? secs : secToBeat(secs);
  const markerBeats = [...new Set(pts.map(([b]) => b).filter((b) => b > 0 && b < L))].sort((a, b) => a - b);
  const Lr = pyRound(L);
  const named = locs.filter(([, n]) => n.trim());
  const ending = named.filter(([, n]) => n.trim().toLowerCase().startsWith('ending')).map(([t]) => t);
  const clickEnd = ending.length ? ending[ending.length - 1] : Lr;

  // ---- ids
  let nextp = Number(value(ref, 'NextPointeeId'));
  const renumber = (e: XmlElement) => {
    for (const x of iter(e)) {
      if (attr(x, 'Id') !== undefined && (['AutomationTarget', 'Pointee', 'ModulationTarget'].includes(x.tag) || x.tag.endsWith('ModulationTarget'))) {
        setAttr(x, 'Id', String(nextp++));
      }
    }
  };

  const tracks = find(ref, 'Tracks')!;
  const tl = [...tracks.children];
  const byName = (n: string) => tl.find((t) => nameOf(t) === n);
  const sections = byName('Sections');
  const click = byName('Click Foundations');
  const proto = tl.find((t) => t.tag === 'AudioTrack' && nameOf(t) === 'Guide');
  if (!sections || !click || !proto) throw new PrepStop('STOP: the reference session needs Sections, Click Foundations and Guide tracks');
  const maxtid = Math.max(...tl.map((t) => Number(attr(t, 'Id'))));
  for (const t of tl) if (t.tag === 'AudioTrack') remove(tracks, t);

  // ---- audio tracks
  const report: PrepResult['tracks'] = [];
  for (let k = 0; k < atracks.length; k++) {
    const st = atracks[k];
    const n = nameOf(st);
    const sc = first(st, 'AudioClip');
    const fname = value(sc, 'SampleRef/FileRef/Name');
    const wav = path.join(song, 'MultiTracks', fname);
    const { sr, frames } = await wavInfo(wav);
    const t = clone(proto);
    renumber(t);
    setAttr(t, 'Id', String(maxtid + 1 + k));
    setValue(t, 'Name/EffectiveName', n);
    setValue(t, 'Name/UserName', n);
    const col = colorFor(n);
    setValue(t, 'Color', col);
    const on = !OFF_RE.test(n);
    setValue(t, 'DeviceChain/Mixer/Speaker/Manual', on ? 'true' : 'false');
    const c = first(t, 'AudioClip');
    setValue(c, 'Name', n);
    setValue(c, 'Color', col);
    for (const p of ['CurrentEnd', 'Loop/LoopEnd', 'Loop/OutMarker', 'Loop/HiddenLoopEnd']) setValue(c, p, pyRepr(L));
    setValue(c, 'ScrollerTimePreserver/RightTime', pyRepr(!isWarped ? secs : (L * 60) / tempo));
    const fr = find(c, 'SampleRef/FileRef')!;
    setValue(fr, 'RelativePath', `MultiTracks/${fname}`);
    setValue(fr, 'Path', path.join(deviceSong, 'MultiTracks', fname));
    const st_ = statSync(wav);
    setValue(fr, 'OriginalFileSize', st_.size);
    setValue(fr, 'OriginalCrc', 0);
    setValue(c, 'SampleRef/LastModDate', Math.trunc(st_.mtimeMs / 1000));
    setValue(c, 'SampleRef/DefaultDuration', frames);
    setValue(c, 'SampleRef/DefaultSampleRate', sr);
    const wm = find(c, 'WarpMarkers')!;
    if (isWarped) {
      // keep the multitracks own markers
      clear(wm);
      [...iter(sc, 'WarpMarker')].forEach((w, i) => {
        subElement(wm, 'WarpMarker', { Id: String(i + 2), SecTime: attr(w, 'SecTime')!, BeatTime: attr(w, 'BeatTime')! });
      });
    } else {
      clear(wm);
      const mb = markerBeats.length ? [0, ...markerBeats, L] : [0, 0.03125];
      mb.forEach((b, i) => subElement(wm, 'WarpMarker', { Id: String(i + 2), SecTime: pyRepr(beatToSec(b)), BeatTime: pyRepr(b) }));
    }
    tracks.children.push(t);
    report.push({ name: n, on, file: fname, sampleRate: sr });
  }

  // ---- sections track
  const scClips = [...iter(sections, 'MidiClip')];
  const protoC = scClips.length > 1 ? scClips[1] : scClips[0];
  const evs = find(sections, 'DeviceChain/MainSequencer/ClipTimeable/ArrangerAutomation/Events')!;
  evs.children = [];
  named.forEach(([t0, n], i) => {
    let t1 = locs.find(([t]) => t > t0)?.[0] ?? Lr;
    t1 = Math.min(t1, Lr);
    if (t1 <= t0) return;
    const c = clone(protoC);
    setAttr(c, 'Id', String(i));
    setAttr(c, 'Time', pyRepr(t0));
    setValue(c, 'CurrentStart', pyRepr(t0));
    setValue(c, 'CurrentEnd', pyRepr(t1));
    setValue(c, 'Loop/LoopStart', '0');
    setValue(c, 'Loop/LoopEnd', Lr);
    setValue(c, 'Loop/StartRelative', pyRepr(t0));
    setValue(c, 'Loop/OutMarker', Lr);
    setValue(c, 'ScrollerTimePreserver/LeftTime', pyRepr(t0));
    setValue(c, 'ScrollerTimePreserver/RightTime', pyRepr(t1));
    setValue(c, 'Name', n);
    evs.children.push(c);
  });

  // ---- click foundations
  const cc = first(click, 'MidiClip');
  for (const p of ['CurrentEnd', 'Loop/LoopEnd', 'Loop/OutMarker', 'Loop/HiddenLoopEnd', 'ScrollerTimePreserver/RightTime']) setValue(cc, p, Lr);
  const sixEight = meter[0] === 6 && meter[1] === 8;
  const [step, acc] = sixEight ? [0.5, 1.5] : tempo <= 82 ? [0.5, 2.0] : [1.0, 4.0];
  const setTs = (clip: XmlElement) => {
    for (const x of iter(clip, 'RemoteableTimeSignature')) {
      setValue(x, 'Numerator', meter[0]);
      setValue(x, 'Denominator', meter[1]);
    }
  };
  setTs(cc);
  for (const c of iter(sections, 'MidiClip')) setTs(c);
  const kts = find(cc, 'Notes/KeyTracks')!;
  const kproto = new Map(kts.children.map((kt) => [value(kt, 'MidiKey'), kt]));
  for (const kt of kts.children) find(kt, 'Notes')!.children = [];
  const bars = barStarts(clickEnd);
  let nid = 1;
  let x = 0;
  while (x < clickEnd - 1e-9) {
    let key: string;
    if (step === 0.5) {
      const below = bars.filter((b) => b <= x + 1e-9);
      const bs = below.length ? Math.max(...below) : 0;
      const r = (x - bs) / acc;
      key = Math.abs(r - pyRound(r)) < 1e-9 ? '60' : '61';
    } else key = bars.some((b) => Math.abs(x - b) < 1e-9) ? '60' : '61';
    const kt = kproto.get(key);
    if (!kt) throw new PrepStop(`STOP: the reference click has no MIDI key ${key}`);
    subElement(find(kt, 'Notes')!, 'MidiNoteEvent', { Time: pyG(x), Duration: '0.25', Velocity: '100', OffVelocity: '64', NoteId: String(nid) });
    nid++;
    x += step;
  }
  setValue(cc, 'Notes/NoteIdGenerator/NextId', nid);

  // ---- main track: tempo + meter
  const main = find(ref, 'MainTrack')!;
  const mx = find(main, 'DeviceChain/Mixer')!;
  setValue(mx, 'Tempo/Manual', tempo !== Math.trunc(tempo) ? pyRepr(tempo) : String(Math.trunc(tempo)));
  setValue(mx, 'TimeSignature/Manual', tsEvents[0][1]);
  const tsid = attr(find(mx, 'TimeSignature/AutomationTarget')!, 'Id');
  const teid = attr(find(mx, 'Tempo/AutomationTarget')!, 'Id');
  for (const env of iter(main, 'AutomationEnvelope')) {
    const pid = value(env, 'EnvelopeTarget/PointeeId');
    const ev = find(env, 'Automation/Events')!;
    const f = ev.children[0];
    ev.children = [f];
    if (pid === tsid) {
      setAttr(f, 'Value', tsEvents[0][1]);
      tsEvents.slice(1).forEach(([t, v], i) => subElement(ev, 'EnumEvent', { Id: String(i + 1), Time: pyG(Number(t)), Value: v }));
    }
    if (pid === teid) {
      setAttr(f, 'Value', pyG(tempo));
      const fid = attr(f, 'Id');
      tev.slice(1).forEach(([t, v], i) => {
        const id = fid && Number(fid) + 1 + i ? Number(fid) + 1 + i : i + 1;
        subElement(ev, 'FloatEvent', { Id: String(id), Time: pyG(t, 17), Value: pyG(v, 9) });
      });
    }
  }

  // ---- locators
  const lw = find(ref, 'Locators/Locators')!;
  const lp = clone(lw.children[0]);
  lw.children = [];
  locs.forEach(([t0, n], i) => {
    const l = clone(lp);
    setAttr(l, 'Id', String(i));
    setValue(l, 'Time', pyG(t0));
    setValue(l, 'Name', n);
    lw.children.push(l);
  });

  // ---- transport / selection
  setValue(ref, 'Transport/LoopStart', 0);
  setValue(ref, 'Transport/LoopLength', Lr);
  setValue(ref, 'Transport/CurrentTime', 0);
  setValue(ref, 'TimeSelection/AnchorTime', 0);
  setValue(ref, 'TimeSelection/OtherTime', pyRepr(L));
  setValue(ref, 'NextPointeeId', String(nextp));

  // ---- repoint click samples to this song's own Samples folder
  let xml = serializeXml(refRoot);
  xml = xml.split(esc(`${refDeviceSong}/Samples/`)).join(esc(`${deviceSong}/Samples/`));

  return {
    xml,
    tempo,
    tempoChanges: tev.length - 1,
    meter,
    lengthBeats: L,
    click: step === 0.5 ? 'eighths' : 'quarters',
    clickUntil: clickEnd,
    sections: named.map(([, n]) => n),
    tracks: report,
  };
}

export { existsSync };

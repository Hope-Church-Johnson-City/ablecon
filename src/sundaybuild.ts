// Build a Hope Church Sunday session from prepped song sessions: Ablecon's version of Jeremy's
// build_sunday.py (Claude Tools on his MultiTracks drive; rules in HOPE MULTITRACKS WORKFLOW.md):
//   - from the template (Hope Multitracks Temp.als): shared Sections, Click Foundations and Guide tracks;
//   - each song = a folded group track (colour 14) named after it, holding its stems (its Guide clips go
//     on the shared Guide track, its click and section clips on the shared ones);
//   - after "flow": the next song starts at this song's Ending marker; this song's stems play on under
//     it, but its Guide / click / sections stop there. After "stop": a STOP marker at the song's end and
//     the next song 2 bars after the next bar line;
//   - a locator "<Title> (<Key>)" at each song's start; each song's own tempo (and Take Tempo changes);
//   - after the last song, its click carries on (a copy, from where its click stops to its last click),
//     and the final STOP goes there;
//   - the stems to copy into <project>/MultiTracks, and the click sounds copied into <project>/Samples.
// One change from the script, at Jeremy's request: the stems are NOT transposed to the set's key
// (`transpose: false`, the default). Ablecon sets each song's key from Shepherd, so the songs stay in
// their own keys and their locators name those. With `transpose: true` it does exactly what the script
// did (the tests compare the two). And one fix: a song's tracks get the set's number of send knobs (`fitSends`).

import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { attr, clone, find, findAll, iter, parseXml, pyG, remove, serializeXml, setAttr, setValue, subElement, value, type XmlElement } from './xmltree.ts';

const NOTES: Record<string, number> = {
  C: 0, 'B#': 0, 'C#': 1, Db: 1, D: 2, 'D#': 3, Eb: 3, E: 4, Fb: 4, F: 5, 'E#': 5, 'F#': 6, Gb: 6, G: 7, 'G#': 8, Ab: 8, A: 9, 'A#': 10, Bb: 10, B: 11, Cb: 11,
};

export function keyPc(k: string): [number, boolean] {
  const t = k.trim();
  const minor = t.endsWith('m') && !(t in NOTES);
  const root = minor ? t.slice(0, -1) : t;
  if (!(root in NOTES)) throw new Error(`unknown key ${t}`);
  return [NOTES[root], minor];
}

/** From the session's key to the set's, the shortest way: -6..+5 (6 → -6, like Jeremy's Goodness Of God). */
export function keyShift(src: string, dst: string, warn: (s: string) => void = () => {}): number {
  const [a, am] = keyPc(src);
  const [b, bm] = keyPc(dst);
  if (am !== bm) warn(`   ! key quality differs ${src} -> ${dst}; transposing by root only`);
  const d = (((b - a) % 12) + 12) % 12;
  return d > 5 ? d - 12 : d;
}

export interface SetSong {
  title: string;
  key: string; // the key for this service
  after?: 'stop' | 'flow';
  session: string; // the prepped song session (.als)
  session_key?: string;
}

export interface SetList {
  name: string; // "Sunday 12 06 26"
  template: string; // Hope Multitracks Temp.als
  group_reference: string; // a finished Sunday (.als), for the group track's layout and the click sounds
  songs: SetSong[];
}

export interface BuildResult {
  xml: string;
  project: string; // <template folder>/<name> Project
  file: string; // <project>/<name>.als
  copies: Array<[string, string]>; // stems to copy: [from, name in <project>/MultiTracks]
  samples: Array<[string, string]>; // click sounds to copy: [from, to]
  missingSamples: string[];
  report: string[];
  songs: Array<{ title: string; key: string; sessionKey: string; shift: number; stems: number; start: number; end: number; after: 'stop' | 'flow'; ending: string }>;
}

const nameOf = (t: XmlElement) => value(t, 'Name/EffectiveName');
const fnum = (x: number) => pyG(x, 17);
const GLOBAL_ID = (e: XmlElement) => attr(e, 'Id') !== undefined && (['AutomationTarget', 'Pointee', 'ModulationTarget'].includes(e.tag) || e.tag.endsWith('ModulationTarget'));
const SEQ: Record<string, string> = {
  AudioTrack: 'DeviceChain/MainSequencer/Sample/ArrangerAutomation/Events',
  MidiTrack: 'DeviceChain/MainSequencer/ClipTimeable/ArrangerAutomation/Events',
};
const clipsOf = (t: XmlElement) => {
  const ev = SEQ[t.tag] ? find(t, SEQ[t.tag]) : undefined;
  return ev ? [...ev.children] : [];
};
const num = (e: XmlElement, p: string) => Number(value(e, p));

async function load(p: string): Promise<XmlElement> {
  return parseXml(gunzipSync(await fs.readFile(p)).toString('utf8'));
}

export function songInfo(songRoot: XmlElement) {
  const ls = find(songRoot, 'LiveSet')!;
  const m = find(ls, 'MainTrack')!;
  const mx = find(m, 'DeviceChain/Mixer')!;
  const tid = attr(find(mx, 'Tempo/AutomationTarget')!, 'Id');
  let tev: Array<[number, number]> = [];
  for (const env of iter(m, 'AutomationEnvelope')) {
    if (value(env, 'EnvelopeTarget/PointeeId') === tid) {
      tev = find(env, 'Automation/Events')!.children.map((x) => [Number(attr(x, 'Time')), Number(attr(x, 'Value'))]);
    }
  }
  if (!tev.length) tev = [[-63072000, num(mx, 'Tempo/Manual')]];
  const locs = findAll(ls, 'Locators/Locators/Locator')
    .map((l) => [Number(value(l, 'Time')), value(l, 'Name')] as [number, string])
    .sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const tracks = [...find(ls, 'Tracks')!.children];
  const stems = tracks.filter((t) => t.tag === 'AudioTrack' && nameOf(t).toLowerCase() !== 'guide');
  const end = Math.max(...stems.flatMap((t) => clipsOf(t).map((c) => num(c, 'CurrentEnd'))));
  let ending = locs.filter(([t, n]) => n.trim().toLowerCase().startsWith('ending') && t > 0 && t < end).map(([t]) => t);
  let endingSrc = 'Ending marker';
  if (!ending.length) {
    // fall back to where the click stops
    const ck = tracks.filter((t) => t.tag === 'MidiTrack' && nameOf(t) === 'Click Foundations');
    const nn = ck.flatMap((t) => clipsOf(t).flatMap((c) => [...iter(c, 'MidiNoteEvent')].map((x) => Number(attr(x, 'Time')))));
    if (nn.length) {
      const sorted = [...nn].sort((a, b) => a - b);
      const diffs = sorted.slice(1).map((b, i) => b - sorted[i]).filter((d) => d > 0);
      const step = nn.length > 1 ? Math.min(...diffs) : 1;
      ending = [Math.max(...nn) + step];
      endingSrc = 'end of click';
    }
  }
  return { tempo: tev, locs, tracks, end, ending: ending.length ? ending[ending.length - 1] : null, endingSrc, nscenes: findAll(ls, 'Scenes/Scene').length };
}

/** Moves an arrangement clip by `off` beats; optionally cuts it at `cut`. Returns null when it's gone. */
function shiftClip(c: XmlElement, off: number, cut: number | null = null): XmlElement | null {
  const t = Number(attr(c, 'Time')) + off;
  const s = num(c, 'CurrentStart') + off;
  let e = num(c, 'CurrentEnd') + off;
  if (cut !== null) {
    if (s >= cut - 1e-9) return null;
    e = Math.min(e, cut);
  }
  setAttr(c, 'Time', fnum(t));
  setValue(c, 'CurrentStart', fnum(s));
  setValue(c, 'CurrentEnd', fnum(e));
  return c;
}

function fixSlots(t: XmlElement, n: number) {
  for (const lst of iter(t, 'ClipSlotList')) {
    if (!lst.children.length) continue;
    while (lst.children.length > n) lst.children.pop();
    while (lst.children.length < n) {
      const nw = clone(lst.children[lst.children.length - 1]);
      setAttr(nw, 'Id', String(lst.children.length));
      lst.children.push(nw);
    }
  }
}

/**
 * Gives a copied track as many send knobs as the set it goes into has return tracks (`like` is a track of that
 * set): Live calls a set corrupt when they differ ("Track has more send knobs than set has return tracks"). A
 * song session can have returns that the set doesn't (Trust In God's has two). Extra knobs go, with any automation
 * of them; missing ones are copied from `like`.
 */
export function fitSends(t: XmlElement, like: XmlElement, renumber: (el: XmlElement) => void): void {
  const sends = find(t, 'DeviceChain/Mixer/Sends');
  if (!sends) return;
  const want = find(like, 'DeviceChain/Mixer/Sends')?.children ?? [];
  const gone = new Set<string>();
  for (const s of sends.children.splice(want.length)) for (const e of iter(s)) if (GLOBAL_ID(e)) gone.add(attr(e, 'Id')!);
  if (gone.size) {
    for (const list of iter(t, 'Envelopes')) {
      list.children = list.children.filter((env) => !find(env, 'EnvelopeTarget/PointeeId') || !gone.has(value(env, 'EnvelopeTarget/PointeeId')));
    }
  }
  for (const s of want.slice(sends.children.length)) {
    const c = clone(s);
    renumber(c);
    sends.children.push(c);
  }
}

/** What placing one song needs from the set it goes into (the builder's, or a set a song is swapped into). */
export interface PlaceContext {
  tracks: XmlElement; // LiveSet/Tracks: the song's group and stems are added at the end
  shared: Record<string, XmlElement>; // the Sections, Click Foundations and Guide tracks
  gref: XmlElement; // a group track to copy for the song's group
  nscenes: number;
  renumber: (el: XmlElement) => void; // new pointee ids
  nextTrackId: () => number;
  clipId: (track: string) => number;
  retarget: (c: XmlElement, sdir: string) => void; // where the clip's sound file will be
}

/**
 * Puts one song into the set at `pos`, as build_sunday.py did for each song: its group and stems,
 * its Guide, click and Sections clips on the shared tracks, and its tempo map and locators (returned).
 * `next` is where the next song starts.
 */
export async function placeSong(ctx: PlaceContext, song: SetSong, pos: number, o: { last: boolean; transpose: boolean; report: string[] }) {
  const { last, transpose, report } = o;
  const sp = song.session;
  const info = songInfo(await load(sp));
  const sdir = path.dirname(sp);
  const mk = /-([A-G][b#]?m?)-[\d.]+bpm$/.exec(path.basename(sdir)); // the MultiTracks folder's key is the real one
  const fk = /-([A-G][b#]?m?)-\d/.exec(path.basename(sp));
  const sessKey = song.session_key || (mk ? mk[1] : fk?.[1]);
  if (!sessKey) throw new Error(`STOP: can't tell the key of ${path.basename(sp)}`);
  const semis = transpose ? keyShift(sessKey, song.key, (s) => report.push(s)) : 0;
  const shownKey = transpose ? song.key : sessKey;
  const flow = (song.after ?? 'stop') === 'flow' && !last;
  if (flow && info.ending === null) throw new Error(`STOP: ${song.title} has no Ending marker to flow from`);
  const cut = flow ? pos + info.ending! : null; // where guide/click/sections stop
  // --- tempo
  const tempo: Array<[number, number]> = [];
  const locs: Array<[number, string]> = [];
  tempo.push([pos, info.tempo[0][1]]);
  for (const [t_, v] of info.tempo.slice(1)) {
    if (t_ < 0) continue;
    if (cut !== null && pos + t_ >= cut - 1e-9) continue;
    tempo.push([pos + t_, v]);
  }
  locs.push([pos, `${song.title} (${shownKey})`]);
  // --- group track
  const g = clone(ctx.gref);
  fitSends(g, ctx.shared.Guide, ctx.renumber);
  ctx.renumber(g);
  const gid = String(ctx.nextTrackId());
  setAttr(g, 'Id', gid);
  setValue(g, 'Name/EffectiveName', song.title);
  setValue(g, 'Name/UserName', song.title);
  setValue(g, 'Color', 14);
  setValue(g, 'TrackUnfolded', 'false');
  fixSlots(g, ctx.nscenes);
  ctx.tracks.children.push(g);
  let nstem = 0;
  for (const st of info.tracks) {
    const n = nameOf(st);
    if (st.tag === 'AudioTrack' && n.toLowerCase() === 'guide') {
      for (const c0 of clipsOf(st)) {
        const c = shiftClip(clone(c0), pos, cut);
        if (!c) continue;
        setAttr(c, 'Id', String(ctx.clipId('Guide')));
        ctx.retarget(c, sdir);
        find(ctx.shared.Guide, SEQ.AudioTrack)!.children.push(c);
      }
      continue;
    }
    if (st.tag === 'MidiTrack' && (n === 'Sections' || n === 'Click Foundations')) {
      for (const c0 of clipsOf(st)) {
        const c = shiftClip(clone(c0), pos, cut);
        if (!c) continue;
        setAttr(c, 'Id', String(ctx.clipId(n)));
        find(ctx.shared[n], SEQ.MidiTrack)!.children.push(c);
      }
      continue;
    }
    if (st.tag !== 'AudioTrack') {
      report.push(`   ! skipped ${st.tag} "${n}" in ${song.title}`);
      continue;
    }
    const t = clone(st);
    fitSends(t, ctx.shared.Guide, ctx.renumber);
    ctx.renumber(t);
    setAttr(t, 'Id', String(ctx.nextTrackId()));
    setValue(t, 'TrackGroupId', gid);
    const r = find(t, 'DeviceChain/AudioOutputRouting')!;
    setValue(r, 'Target', 'AudioOut/GroupTrack');
    setValue(r, 'UpperDisplayString', 'Group');
    setValue(r, 'LowerDisplayString', '');
    for (const env of iter(t, 'AutomationEnvelope')) {
      for (const x of find(env, 'Automation/Events')!.children) {
        if (Number(attr(x, 'Time')) >= 0) setAttr(x, 'Time', fnum(Number(attr(x, 'Time')) + pos));
      }
    }
    for (const c of clipsOf(t)) {
      shiftClip(c, pos);
      setValue(c, 'PitchCoarse', String(Math.trunc(num(c, 'PitchCoarse')) + semis));
      ctx.retarget(c, sdir);
    }
    fixSlots(t, ctx.nscenes);
    ctx.tracks.children.push(t);
    nstem++;
  }
  let end = pos + info.end;
  if (last && info.ending !== null) {
    // keep the click going after the last song: a copy of its click starting where its click stops
    // (Ending marker), up to the copy's last click; the final STOP goes there (Jeremy's Sundays)
    const e = pos + info.ending;
    const ck = find(ctx.shared['Click Foundations'], SEQ.MidiTrack)!;
    const mine = ck.children.filter((c) => num(c, 'CurrentStart') >= pos - 1e-9);
    for (const c of mine) {
      if (num(c, 'CurrentStart') >= e - 1e-9) remove(ck, c);
      else if (num(c, 'CurrentEnd') > e) setValue(c, 'CurrentEnd', fnum(e));
    }
    let notesEnd = 0;
    for (const st of info.tracks) {
      if (st.tag !== 'MidiTrack' || nameOf(st) !== 'Click Foundations') continue;
      for (const c of clipsOf(st)) {
        const nn = [...iter(c, 'MidiNoteEvent')].map((x) => Number(attr(x, 'Time'))).sort((a, b) => a - b);
        if (!nn.length) continue;
        const diffs = nn.slice(1).map((b, k) => b - nn[k]).filter((d) => d > 0);
        const step = diffs.length ? Math.min(...diffs) : 1.0;
        const sr = find(c, 'Loop/StartRelative');
        const rel0 = sr ? Number(attr(sr, 'Value')) : 0;
        const c2 = clone(c);
        shiftClip(c2, e);
        const cend = num(c2, 'CurrentStart') + (nn[nn.length - 1] + step - rel0);
        if (num(c2, 'CurrentEnd') > cend) setValue(c2, 'CurrentEnd', fnum(cend));
        setAttr(c2, 'Id', String(ctx.clipId('Click Foundations')));
        ck.children.push(c2);
        notesEnd = Math.max(notesEnd, num(c2, 'CurrentEnd'));
      }
    }
    if (notesEnd > end) {
      end = notesEnd;
      report.push(`   + click continues after the last song until ${fnum(end)}`);
    }
  }
  report.push(`${song.title.padEnd(34)} ${song.key.padStart(3)}  from ${path.basename(sp)}  shift ${semis >= 0 ? '+' : ''}${semis}  ${nstem} stems  `
    + `${fnum(pos)}-${fnum(end)}  then ${flow ? `FLOW at ${fnum(cut!)} (${info.endingSrc})` : 'STOP'}`);
  const placed = { title: song.title, key: song.key, sessionKey: sessKey, shift: semis, stems: nstem, start: pos, end, after: (flow ? 'flow' : 'stop') as 'flow' | 'stop', ending: info.endingSrc };
  let next: number;
  if (flow) next = cut!;
  else {
    locs.push([end, 'STOP']);
    next = Math.ceil(end / 4 - 1e-9) * 4 + 8; // next bar line + 2 bars
  }
  return { tempo, locs, song: placed, next, flow, info };
}

export interface BuildOptions {
  transpose?: boolean; // the script's key changes (default false: Ablecon sets keys from Shepherd)
  out?: string; // the project folder (default: <template folder>/<name> Project)
  noCopy?: boolean; // point at the songs' own stems instead of copies in the project
}

/** Builds the Sunday session's XML and what to copy; writes nothing. */
export async function buildSunday(S: SetList, opts: BuildOptions = {}): Promise<BuildResult> {
  const name = S.name;
  const projLocal = opts.out ?? path.join(path.dirname(S.template), `${name} Project`);
  const outAls = path.join(projLocal, `${name}.als`);
  if (existsSync(outAls)) throw new Error(`STOP: ${outAls} already exists - not overwriting`);

  const root = await load(S.template);
  const ls = find(root, 'LiveSet')!;
  const tracks = find(ls, 'Tracks')!;
  const nscenes = findAll(ls, 'Scenes/Scene').length;
  const gref = find(await load(S.group_reference), 'LiveSet/Tracks')!.children.find((t) => t.tag === 'GroupTrack');
  if (!gref) throw new Error('STOP: the group reference has no group track');
  const T = new Map(tracks.children.map((t) => [nameOf(t), t]));
  const shared: Record<string, XmlElement> = {};
  for (const k of ['Sections', 'Click Foundations', 'Guide']) {
    const t = T.get(k);
    if (!t) throw new Error(`STOP: the template has no ${k} track`);
    shared[k] = t;
    find(t, SEQ[t.tag])!.children = [];
  }
  let nextp = Number(value(ls, 'NextPointeeId'));
  const renumber = (el: XmlElement) => {
    for (const e of iter(el)) if (GLOBAL_ID(e)) setAttr(e, 'Id', String(nextp++));
  };
  let trackId = Math.max(...tracks.children.map((t) => Number(attr(t, 'Id')))) + 1;
  const clipIds: Record<string, number> = { Sections: 0, 'Click Foundations': 0, Guide: 0 };
  const tempo: Array<[number, number]> = [];
  const locs: Array<[number, string]> = [];
  const report: string[] = [];
  const copies: Array<[string, string]> = [];
  const used = new Map<string, string>();
  const songsOut: BuildResult['songs'] = [];
  let pos = 0;

  const retarget = (c: XmlElement, sdir: string) => {
    const fr = find(c, 'SampleRef/FileRef')!;
    const rel = value(fr, 'RelativePath');
    const src = path.normalize(path.join(sdir, rel));
    if (opts.noCopy) {
      setValue(fr, 'Path', src);
      return;
    }
    let dst = used.get(src);
    if (!dst) {
      const ext = path.extname(src);
      const base = path.basename(src, ext);
      dst = base + ext;
      // "Drums.wav" and "drums.wav" are the same file on a Mac's disk (the script missed that).
      const taken = new Set([...used.values()].map((n) => n.toLowerCase()));
      for (let k = 1; taken.has(dst.toLowerCase()); k++) dst = `${base}-${k}${ext}`;
      used.set(src, dst);
      copies.push([src, dst]);
    }
    setValue(fr, 'RelativePath', `MultiTracks/${dst}`);
    setValue(fr, 'Path', path.join(projLocal, 'MultiTracks', dst));
  };

  const ctx: PlaceContext = {
    tracks, shared, gref, nscenes, renumber,
    nextTrackId: () => trackId++,
    clipId: (n) => clipIds[n]++,
    retarget,
  };
  for (let i = 0; i < S.songs.length; i++) {
    const song = S.songs[i];
    const placed = await placeSong(ctx, song, pos, { last: i === S.songs.length - 1, transpose: !!opts.transpose, report });
    tempo.push(...placed.tempo);
    locs.push(...placed.locs);
    songsOut.push(placed.song);
    pos = placed.next;
  }
  // --- main track tempo / meter
  const mx = find(ls, 'MainTrack/DeviceChain/Mixer')!;
  const tid = attr(find(mx, 'Tempo/AutomationTarget')!, 'Id');
  const tsid = attr(find(mx, 'TimeSignature/AutomationTarget')!, 'Id');
  setValue(mx, 'Tempo/Manual', pyG(tempo[0][1]));
  setValue(mx, 'TimeSignature/Manual', 201);
  for (const env of iter(find(ls, 'MainTrack')!, 'AutomationEnvelope')) {
    const pid = value(env, 'EnvelopeTarget/PointeeId');
    const ev = find(env, 'Automation/Events')!;
    const first = ev.children[0];
    ev.children = [first];
    if (pid === tsid) setAttr(first, 'Value', '201');
    if (pid === tid) {
      setAttr(first, 'Value', pyG(tempo[0][1]));
      let cur = tempo[0][1];
      let k = 1;
      for (const [t_, v] of tempo.slice(1)) {
        if (Math.abs(v - cur) < 1e-9) continue;
        subElement(ev, 'FloatEvent', { Id: String(k++), Time: fnum(t_), Value: pyG(cur, 9) });
        subElement(ev, 'FloatEvent', { Id: String(k++), Time: fnum(t_), Value: pyG(v, 9) });
        cur = v;
      }
    }
  }
  // --- locators
  const lw = find(ls, 'Locators/Locators')!;
  const lp = clone(lw.children[0]);
  lw.children = locs.map(([t_, n], i) => {
    const l = clone(lp);
    setAttr(l, 'Id', String(i));
    setValue(l, 'Time', fnum(t_));
    setValue(l, 'Name', n);
    return l;
  });
  setValue(ls, 'Transport/LoopStart', 0);
  setValue(ls, 'Transport/LoopLength', Math.max(4, Math.ceil(pos)));
  setValue(ls, 'Transport/CurrentTime', 0);
  setValue(ls, 'NextPointeeId', String(nextp));
  // --- click sounds: Samples/Imported + Samples/Processed/Freeze into the project (like Collect All)
  const refSamples = path.join(path.dirname(S.group_reference), 'Samples');
  const missing = new Set<string>();
  const samples: Array<[string, string]> = [];
  for (const sr of iter(root, 'SampleRef')) {
    const fr = find(sr, 'FileRef');
    if (!fr || !find(fr, 'Path')) continue;
    const v = attr(find(fr, 'Path')!, 'Value') || '';
    const m = /\/Samples\/((?:Imported|Processed\/Freeze)\/[^/]+)$/.exec(v);
    if (!m || v.startsWith(projLocal)) continue;
    const sub = m[1];
    let src = path.join(refSamples, sub);
    const dst = path.join(projLocal, 'Samples', sub);
    if (!existsSync(src)) {
      if (existsSync(v)) src = v;
      else {
        missing.add(sub);
        continue;
      }
    }
    if (!samples.some(([, d]) => d === dst)) samples.push([src, dst]);
    if (find(fr, 'RelativePathType')) setValue(fr, 'RelativePathType', 3);
    if (find(fr, 'RelativePath')) setValue(fr, 'RelativePath', `Samples/${sub}`);
    setValue(fr, 'Path', dst);
  }
  report.push(`   click sounds: ${samples.length} to copy into Samples/${missing.size ? `  ! not found: ${JSON.stringify([...missing].sort())}` : ''}`);
  return { xml: serializeXml(root), project: projLocal, file: outAls, copies, samples, missingSamples: [...missing], report, songs: songsOut };
}

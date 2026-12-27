// Session Builder's Swap: change one song of a Sunday set (already built, open in Live) for another,
// by editing the saved set (.als):
//   1. the old song's block (its locator to the next song's) comes out and everything after it moves
//      by the difference in length (src/relayout.ts, as Join/Move/Remove do), so every later song keeps
//      its place relative to the end of the swapped one, and its tempo;
//   2. the old song's group and stem tracks go (refused if they hold anything outside its block);
//   3. the new song goes in where the old one was:
//      - from a prepped song session: exactly as Build Sundays puts a song in (`placeSong`,
//        src/sundaybuild.ts): its group (a copy of the old one's), stems, its Guide/click/Sections clips
//        on the shared tracks, its tempo map, its locator, and a STOP if the old song had one; if the old
//        song ran straight into the next, the new one does too, from its Ending marker; the gap after a
//        STOP is kept as it was (from the bar line after the song's end);
//      - back from the set as it was (Swap back): the old song's block exactly as it was there.
// The stems are copied into the project's MultiTracks folder first (never over another file), and the
// new set is read back and checked before anything is written.

import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { relayoutXml, type Placement, type SongSpan } from './relayout.ts';
import { fitSends, placeSong, songInfo, type PlaceContext } from './sundaybuild.ts';
import { attr, clone, el, find, findAll, iter, parseXml, pyG, serializeXml, setAttr, setValue, value, type XmlElement } from './xmltree.ts';

const eps = 1e-6;
const fnum = (x: number) => pyG(x, 17);
const nameOf = (t: XmlElement) => value(t, 'Name/EffectiveName');
const SEQ: Record<string, string> = {
  AudioTrack: 'DeviceChain/MainSequencer/Sample/ArrangerAutomation/Events',
  MidiTrack: 'DeviceChain/MainSequencer/ClipTimeable/ArrangerAutomation/Events',
};
const SHARED = ['Sections', 'Click Foundations', 'Guide'];
const GLOBAL_ID = (e: XmlElement) => attr(e, 'Id') !== undefined && (['AutomationTarget', 'Pointee', 'ModulationTarget'].includes(e.tag) || e.tag.endsWith('ModulationTarget'));
const clipsOf = (t: XmlElement) => {
  const ev = SEQ[t.tag] ? find(t, SEQ[t.tag]) : undefined;
  return ev ? ev.children : [];
};
const num = (e: XmlElement, p: string) => Number(value(e, p));
const barCeil = (x: number) => Math.ceil(x / 4 - 1e-9) * 4;
const groupIdOf = (t: XmlElement) => (find(t, 'TrackGroupId') ? value(t, 'TrackGroupId') : '-1');

/** Where the new song comes from. */
export type SwapSource =
  | { from: 'session'; session: string; title: string } // a prepped song session
  | { from: 'backup'; xml: string; songs: SongSpan[]; index: number; title: string }; // a song's block in the set as it was

export interface SwapPlan {
  xml: string;
  copies: Array<[string, string]>; // stems to copy into <project>/MultiTracks: [from, name]
  oldTitle: string; // the old song's group
  newTitle: string; // the new song's group
  newSong: string; // the start of the new song's locator (its name)
  start: number;
  length: number; // the new block, to the next song (Infinity for the last)
  shift: number; // how far the song after it moved
  starts: number[]; // where each song (in order) starts now
  report: string[];
}

/** A group track and every track inside it. */
function membersOf(tracks: XmlElement, g: XmlElement) {
  const members = new Set([attr(g, 'Id')!]);
  const out = [g];
  for (const t of tracks.children) {
    if (t !== g && members.has(groupIdOf(t))) {
      out.push(t);
      if (t.tag === 'GroupTrack') members.add(attr(t, 'Id')!);
    }
  }
  return out;
}

/**
 * The song's group and its tracks: the group whose stems start where the song starts (Build Sundays
 * names it after the email's title, "Angels (Glory to God)", which the locator may not carry); else the
 * group named after the song.
 */
function songGroup(tracks: XmlElement, start: number, title: string) {
  const groups = tracks.children.filter((t) => t.tag === 'GroupTrack');
  const first = (g: XmlElement) => {
    const s = membersOf(tracks, g).flatMap((t) => clipsOf(t).map((c) => num(c, 'CurrentStart')));
    return s.length ? Math.min(...s) : NaN;
  };
  let hits = groups.filter((g) => Math.abs(first(g) - start) < 0.01);
  if (hits.length !== 1) hits = groups.filter((g) => nameOf(g) === title);
  if (hits.length !== 1) hits = groups.filter((g) => nameOf(g).startsWith(`${title} (`));
  if (hits.length !== 1) throw new Error(`Ablecon can't tell which group track holds "${title}"'s stems: this only works on sets Build Sundays made`);
  return membersOf(tracks, hits[0]);
}

const tempoEnvelope = (root: XmlElement) => {
  const mx = find(root, 'LiveSet/MainTrack/DeviceChain/Mixer')!;
  const tid = attr(find(mx, 'Tempo/AutomationTarget')!, 'Id');
  for (const env of iter(find(root, 'LiveSet/MainTrack')!, 'AutomationEnvelope')) {
    if (value(env, 'EnvelopeTarget/PointeeId') === tid) return { mx, events: find(env, 'Automation/Events')! };
  }
  return { mx, events: null };
};

/** Gives copied tracks new pointee ids and track ids, keeping what refers to them inside the copies. */
function renumberCopies(tracks: XmlElement[], nextPointee: () => number, nextTrack: () => number) {
  const ids = new Map<string, string>();
  for (const t of tracks) for (const e of iter(t)) if (GLOBAL_ID(e)) {
    const id = String(nextPointee());
    ids.set(attr(e, 'Id')!, id);
    setAttr(e, 'Id', id);
  }
  for (const t of tracks) for (const e of iter(t, 'PointeeId')) {
    const v = attr(e, 'Value');
    if (v && ids.has(v)) setAttr(e, 'Value', ids.get(v)!);
  }
  const trackIds = new Map<string, string>();
  for (const t of tracks) {
    const id = String(nextTrack());
    trackIds.set(attr(t, 'Id')!, id);
    setAttr(t, 'Id', id);
  }
  for (const t of tracks) {
    const g = groupIdOf(t);
    if (trackIds.has(g)) setValue(t, 'TrackGroupId', trackIds.get(g)!);
  }
}

function shiftClip(c: XmlElement, off: number) {
  setAttr(c, 'Time', fnum(Number(attr(c, 'Time')) + off));
  setValue(c, 'CurrentStart', fnum(num(c, 'CurrentStart') + off));
  setValue(c, 'CurrentEnd', fnum(num(c, 'CurrentEnd') + off));
}

export interface SwapOptions {
  project: string; // the set's project folder (stems are copied into its MultiTracks folder)
  taken?: Map<string, string>; // stems already copied into MultiTracks: from -> name (.stem_copies.json)
}

/** What it takes to give copied tracks and clips ids of their own in the set they go into. */
interface Ids {
  nextPointee: () => number;
  nextTrack: () => number;
  clipId: (track: string) => number;
}

/**
 * A song's block from the set as it was (`source.xml`, the song `source.index` of `source.songs`), moved
 * to start at `at`: its group and stem tracks (ids renumbered), its clips on the shared tracks (added to
 * `shared`), its locators and its tempo points.
 */
function copyBlock(source: { xml: string; songs: SongSpan[]; index: number; title: string }, at: number, ids: Ids, shared: Record<string, XmlElement>) {
  const broot = parseXml(source.xml);
  const btracks = find(broot, 'LiveSet/Tracks')!;
  const b = source.songs[source.index];
  const bNext = source.songs[source.index + 1]?.start ?? Infinity;
  const off = at - b.start;
  const copied = songGroup(btracks, b.start, source.title).map(clone);
  renumberCopies(copied, ids.nextPointee, ids.nextTrack);
  // The set may have more or fewer return tracks than it had then.
  for (const t of copied) fitSends(t, shared.Guide, (el) => { for (const e of iter(el)) if (GLOBAL_ID(e)) setAttr(e, 'Id', String(ids.nextPointee())); });
  for (const t of copied) {
    for (const c of clipsOf(t)) shiftClip(c, off);
    for (const env of iter(t, 'AutomationEnvelope')) {
      for (const x of find(env, 'Automation/Events')?.children ?? []) {
        if (Number(attr(x, 'Time')) >= 0) setAttr(x, 'Time', fnum(Number(attr(x, 'Time')) + off));
      }
    }
  }
  for (const s of SHARED) {
    const bt = btracks.children.find((x) => nameOf(x) === s && SEQ[x.tag]);
    if (!bt) continue;
    for (const c0 of clipsOf(bt)) {
      const t = num(c0, 'CurrentStart');
      if (t < b.start - eps || t >= bNext - eps) continue;
      const c = clone(c0);
      shiftClip(c, off);
      setAttr(c, 'Id', String(ids.clipId(s)));
      find(shared[s], SEQ[shared[s].tag])!.children.push(c);
    }
  }
  const locs: Array<[number, string]> = [];
  for (const l of findAll(broot, 'LiveSet/Locators/Locators/Locator')) {
    const t = num(l, 'Time');
    if (t >= b.start - eps && t < bNext - eps) locs.push([t + off, value(l, 'Name')]);
  }
  const tempo: Array<[number, number]> = [];
  const bt = tempoEnvelope(broot).events;
  if (bt) {
    const ev = bt.children.map((x) => [Number(attr(x, 'Time')), Number(attr(x, 'Value'))] as [number, number]);
    const before = ev.filter(([t]) => t <= b.start + eps).at(-1);
    tempo.push([at, before ? before[1] : ev[0][1]]);
    for (const [t, v] of ev) if (t > b.start + eps && t < bNext - eps) tempo.push([t + off, v]);
  }
  const points = bt ? blockPoints(bt, b.start, bNext, at) : [];
  // Did the tempo glide into the song (in the gap before it) rather than step? From where, then.
  const last = bt?.children.filter((x) => timeOf(x) < b.start - eps).at(-1);
  const stepped = !!bt && bt.children.some((x) => Math.abs(timeOf(x) - b.start) < eps) && laneValue(bt.children, b.start, 'before') !== laneValue(bt.children, b.start, 'after');
  const into = last && !stepped ? { from: b.start - timeOf(last), value: attr(last, 'Value')! } : null;
  return { tracks: copied, group: nameOf(copied[0]), locs, tempo, ramp: hasRamp(points) ? points : null, into };
}

type Side = 'before' | 'after';
const timeOf = (x: XmlElement) => Number(attr(x, 'Time'));
/** An automation lane's value (as written) at `t`: at a step, the one before or after it. */
function laneValue(points: XmlElement[], t: number, side: Side): string | null {
  const here = points.filter((x) => Math.abs(timeOf(x) - t) < eps);
  if (here.length) return attr(side === 'before' ? here[0] : here[here.length - 1], 'Value')!;
  const before = points.filter((x) => timeOf(x) < t).at(-1);
  const next = points.find((x) => timeOf(x) > t);
  if (!before || !next || before.tag !== 'FloatEvent') return attr((before ?? next)!, 'Value') ?? null;
  const [a, b] = [Number(attr(before, 'Value')), Number(attr(next, 'Value'))];
  return a === b ? attr(before, 'Value')! : pyG(a + ((b - a) * (t - timeOf(before))) / (timeOf(next) - timeOf(before)), 9);
}
/** A lane's own points from `from` to `to`, with its value at both ends, moved to start at `at`. */
function blockPoints(events: XmlElement, from: number, to: number, at: number): XmlElement[] {
  const all = events.children;
  if (!all.length) return [];
  const point = (t: number, v: string) => el(all[0].tag, { Id: '0', Time: fnum(t), Value: v });
  const own = all.filter((x) => timeOf(x) > from + eps && timeOf(x) < to - eps).map((x) => {
    const c = clone(x);
    setAttr(c, 'Time', fnum(timeOf(x) + at - from));
    return c;
  });
  return [point(at, laneValue(all, from, 'after')!), ...own, ...(to === Infinity ? [] : [point(at + to - from, laneValue(all, to, 'before')!)])];
}
/** Does the value glide anywhere (rather than step)? */
const hasRamp = (points: XmlElement[]) => points.some((x, i) => i > 0 && timeOf(x) > timeOf(points[i - 1]) + eps && attr(x, 'Value') !== attr(points[i - 1], 'Value'));

/** Puts points into a lane between `start` and `end`: after what ends at `start`, before what begins at `end`. */
function putPoints(events: XmlElement, start: number, end: number, points: XmlElement[]) {
  let id = Math.max(0, ...events.children.map((x) => Number(attr(x, 'Id')))) + 1;
  for (const p of points) setAttr(p, 'Id', String(id++));
  const keep = events.children.filter((x) => !(timeOf(x) > start + eps && timeOf(x) < end - eps));
  const all = [...keep.map((x) => ({ x, t: timeOf(x), o: Math.abs(timeOf(x) - end) < eps ? 2 : 0 })), ...points.map((x, i) => ({ x, t: timeOf(x), o: 1 + i / 1e6 }))];
  all.sort((a, b) => a.t - b.t || a.o - b.o);
  events.children = all.map((a) => a.x);
}

/**
 * Whatever else was automated during a song that comes back from the set as it was: the time signature and
 * the rest of the main track, and the shared tracks' (Sections, click, guide). The songs around it keep theirs.
 */
function carryAutomation(root: XmlElement, source: { xml: string; songs: SongSpan[]; index: number }, start: number, end: number) {
  const broot = parseXml(source.xml);
  const b = source.songs[source.index];
  const bNext = source.songs[source.index + 1]?.start ?? Infinity;
  const lanes = (r: XmlElement) => {
    const main = find(r, 'LiveSet/MainTrack') ?? find(r, 'LiveSet/MasterTrack');
    const from = [main, ...SHARED.map((s) => find(r, 'LiveSet/Tracks')!.children.find((x) => nameOf(x) === s && SEQ[x.tag]))];
    const tempo = tempoEnvelope(r).events; // (written by writeTempo)
    return new Map(from.flatMap((t) => (t ? [...iter(t, 'AutomationEnvelope')] : [])).map((e) => [value(e, 'EnvelopeTarget/PointeeId'), find(e, 'Automation/Events')] as const)
      .filter((x): x is [string, XmlElement] => !!x[1]?.children.length && x[1] !== tempo));
  };
  const now = lanes(root);
  for (const [id, was] of lanes(broot)) {
    const events = now.get(id);
    if (!events) continue;
    const points = blockPoints(was, b.start, bNext, start);
    const before = laneValue(events.children, start, 'before')!;
    const after = end === Infinity ? null : laneValue(events.children, end, 'after');
    if (points.every((p) => attr(p, 'Value') === before) && (after === null || after === before)) continue;
    const edge = (t: number, v: string) => el(events.children[0].tag, { Id: '0', Time: fnum(t), Value: v });
    const has = (t: number) => events.children.some((x) => Math.abs(timeOf(x) - t) < eps);
    putPoints(events, start, end, [...(has(start) ? [] : [edge(start, before)]), ...points, ...(after === null || has(end) ? [] : [edge(end, after)])]);
  }
}

/**
 * The song's tempo from `start` to `end` (builder style: a step at each change), between the songs
 * before and after, which keep theirs. `first`: it's the first song, so the set starts at its tempo.
 */
function writeTempo(root: XmlElement, start: number, end: number, tempo: Array<[number, number]>, first: boolean, ramp: XmlElement[] | null = null, into: { from: number; value: string } | null = null) {
  const { mx, events } = tempoEnvelope(root);
  if (!events || !tempo.length) return;
  const inside = (t: number) => t > start + eps && t < end - eps;
  const keep = events.children.filter((x) => !inside(Number(attr(x, 'Time'))));
  let id = Math.max(0, ...events.children.map((x) => Number(attr(x, 'Id')))) + 1;
  const kind = events.children[0]?.tag ?? 'FloatEvent';
  const mk = (t: number, v: number): XmlElement => el(kind, { Id: String(id++), Time: fnum(t), Value: pyG(v, 9) });
  const points: XmlElement[] = [];
  let cur = tempo[0][1];
  points.push(mk(start, cur));
  for (const [t, v] of tempo.slice(1)) {
    if (Math.abs(v - cur) < 1e-9) continue;
    points.push(mk(t, cur), mk(t, v));
    cur = v;
  }
  if (end !== Infinity) points.push(mk(end, cur));
  // The songs around it hold their tempo right up to it, and from its end: without a point there Live
  // would glide from the tempo before to this song's.
  const has = (t: number) => events.children.some((x) => Math.abs(Number(attr(x, 'Time')) - t) < eps);
  const prev = events.children.filter((x) => timeOf(x) < start - eps).at(-1);
  const glides = !!into && !!prev && Math.abs(start - timeOf(prev) - into.from) < 1e-3 && attr(prev, 'Value') === into.value; // as it was then
  const lead = first || glides || has(start) ? null : mk(start, Number(laneValue(events.children, start, 'before')));
  const tail = end === Infinity || has(end) ? null : mk(end, Number(laneValue(events.children, end, 'after')));
  if (ramp) points.splice(0, points.length, ...ramp.map((x) => (setAttr(x, 'Id', String(id++)), x))); // it glides: exactly its own points
  if (first) {
    // The first song: the set's starting tempo is this song's.
    const before = keep.find((x) => Number(attr(x, 'Time')) < start - eps);
    if (before) setAttr(before, 'Value', pyG(tempo[0][1], 9));
    setValue(mx, 'Tempo/Manual', pyG(tempo[0][1]));
  }
  if (lead) points.unshift(lead);
  if (tail) points.push(tail);
  // After the points at the song's start (the song before's end), and before those at the next start.
  const all = [...keep.map((x) => ({ x, t: Number(attr(x, 'Time')), o: Math.abs(Number(attr(x, 'Time')) - end) < eps ? 2 : 0 })),
    ...points.map((x, i) => ({ x, t: Number(attr(x, 'Time')), o: 1 + i / 1e6 }))];
  all.sort((a, b) => a.t - b.t || a.o - b.o);
  events.children = all.map((a) => a.x);
}

/** Adds locators (copies of the set's first one), all in time order. */
function writeLocators(ls: XmlElement, locs: Array<[number, string]>) {
  const lw = find(ls, 'Locators/Locators')!;
  if (!lw.children.length) throw new Error('the set has no locators');
  const proto = lw.children[0];
  let lid = Math.max(...lw.children.map((l) => Number(attr(l, 'Id')))) + 1;
  for (const [t, name] of locs) {
    const l = clone(proto);
    setAttr(l, 'Id', String(lid++));
    setValue(l, 'Time', fnum(t));
    setValue(l, 'Name', name);
    lw.children.push(l);
  }
  lw.children.sort((a, b) => num(a, 'Time') - num(b, 'Time'));
}

/**
 * Swaps song `k` (songs in arrangement order; `songs[k].name` is its title, its group's name) for `source`.
 * Writes nothing: returns the new set and the stems to copy.
 */
export async function swapXml(xml: string, songs: SongSpan[], k: number, source: SwapSource, opts: SwapOptions): Promise<SwapPlan> {
  const n = songs.length;
  if (!(k >= 0 && k < n)) throw new Error('no such song');
  const S = songs.map((s) => s.start);
  const old = songs[k];
  const last = k === n - 1;
  const flow = !old.stopAtEnd && !last;
  const report: string[] = [];

  // ---- the new song's length, and where the next song goes
  let newNext: number | null = null; // the next song's new start
  let info: ReturnType<typeof songInfo> | null = null;
  let srcRoot: XmlElement | null = null;
  if (source.from === 'session') {
    srcRoot = parseXml(gunzipSync(await fs.readFile(source.session)).toString('utf8'));
    info = songInfo(srcRoot);
    if (!last) {
      if (flow) {
        if (info.ending === null) throw new Error(`"${old.name}" runs straight into the next song, and ${path.basename(source.session)} has no Ending marker to do that from`);
        newNext = S[k] + info.ending;
      } else {
        // The gap after the STOP stays as it was, from the bar line after the song's end.
        newNext = barCeil(S[k] + info.end) + (S[k + 1] - barCeil(old.end));
      }
    }
  } else if (!last) {
    const b = source.songs[source.index];
    const bNext = source.songs[source.index + 1];
    if (!bNext) throw new Error('the song was the last one then; it can only go back as the last one');
    newNext = S[k] + (bNext.start - b.start);
  } else if (source.songs[source.index + 1]) {
    throw new Error('the song wasn\'t the last one then; it can only go back where it was');
  }
  const shift = newNext === null ? 0 : newNext - S[k + 1];

  // Where every later song starts now. A song running straight into the next takes it along by as much;
  // after a STOP the next song starts as Build Sundays puts it: the same gap from the bar line after the
  // STOP as before (so the later songs stay on the bar lines, and gaps changed by hand stay).
  const starts = [...S];
  let by = shift;
  for (let j = k + 1; j < n; j++) {
    starts[j] = S[j] + by;
    if (j + 1 < n && songs[j].stopAtEnd) {
      const next = barCeil(songs[j].end + by) + (S[j + 1] - barCeil(songs[j].end));
      by = next - S[j + 1];
    }
  }

  // ---- 1. the old block out, everything after it moved
  const place: Placement[] = songs.map((s, j) => {
    if (j === k) return null;
    const nextStart = j + 1 < n ? (j + 1 === k ? S[k] : starts[j + 1]) : Infinity;
    return { start: starts[j], length: nextStart - starts[j] };
  });
  // Which group is the old song's, found while its clips are still there.
  const before = songGroup(find(parseXml(xml), 'LiveSet/Tracks')!, S[k], old.name);
  const oldIds = new Set(before.map((t) => attr(t, 'Id')));
  const oldGroupName = nameOf(before[0]);
  if (source.from === 'session') {
    const dup = find(parseXml(xml), 'LiveSet/Tracks')!.children.find((t) => t.tag === 'GroupTrack' && nameOf(t) === source.title && !oldIds.has(attr(t, 'Id')));
    if (dup) throw new Error(`"${source.title}" is already in the set`);
  }
  const moved = relayoutXml(xml, songs, place).xml;
  const root = parseXml(moved);
  const ls = find(root, 'LiveSet')!;
  const tracks = find(ls, 'Tracks')!;
  const nscenes = findAll(ls, 'Scenes/Scene').length;

  // ---- 2. the old song's tracks go
  const oldTracks = tracks.children.filter((t) => oldIds.has(attr(t, 'Id')));
  const left = oldTracks.flatMap((t) => clipsOf(t));
  if (left.length) {
    throw new Error(`"${old.name}"'s tracks have clips outside the song (on "${nameOf(oldTracks.find((t) => clipsOf(t).length)!)}"): Ablecon won't take them out`);
  }
  const at = tracks.children.indexOf(oldTracks[0]);
  tracks.children = tracks.children.filter((t) => !oldTracks.includes(t));

  const shared: Record<string, XmlElement> = {};
  for (const s of SHARED) {
    const t = tracks.children.find((x) => nameOf(x) === s && SEQ[x.tag]);
    if (!t) throw new Error(`the set has no ${s} track: this only works on sets Build Sundays made`);
    shared[s] = t;
  }
  let nextp = Number(value(ls, 'NextPointeeId'));
  let trackId = Math.max(...tracks.children.map((t) => Number(attr(t, 'Id')))) + 1;
  const clipIds: Record<string, number> = {};
  for (const s of SHARED) clipIds[s] = Math.max(-1, ...clipsOf(shared[s]).map((c) => Number(attr(c, 'Id')))) + 1;
  const added: XmlElement[] = [];
  const locs: Array<[number, string]> = [];
  let ramp: XmlElement[] | null = null;
  let into: { from: number; value: string } | null = null;
  let tempo: Array<[number, number]> = []; // points in the new block (builder style: [time, value] steps)
  const copies: Array<[string, string]> = [];
  let newTitle: string;

  if (source.from === 'session') {
    // ---- 3. the new song, as Build Sundays puts a song in
    newTitle = source.title;
    const mtDir = path.join(opts.project, 'MultiTracks');
    const onDisk = new Set(existsSync(mtDir) ? await fs.readdir(mtDir) : []);
    const taken = new Map(opts.taken ?? []);
    const names = new Set([...onDisk, ...taken.values()].map((n) => n.toLowerCase())); // a Mac's disk ignores capitals
    const retarget = (c: XmlElement, sdir: string) => {
      const fr = find(c, 'SampleRef/FileRef')!;
      const src = path.normalize(path.join(sdir, value(fr, 'RelativePath')));
      let dst = taken.get(src);
      if (!dst) {
        const ext = path.extname(src);
        const base = path.basename(src, ext);
        dst = base + ext;
        for (let i = 1; names.has(dst.toLowerCase()); i++) dst = `${base}-${i}${ext}`;
        taken.set(src, dst);
        names.add(dst.toLowerCase());
        copies.push([src, dst]);
      }
      setValue(fr, 'RelativePath', `MultiTracks/${dst}`);
      setValue(fr, 'Path', path.join(mtDir, dst));
    };
    const holder = el('Tracks');
    const ctx: PlaceContext = {
      tracks: holder, shared, gref: oldTracks[0], nscenes,
      renumber: (el) => { for (const e of iter(el)) if (GLOBAL_ID(e)) setAttr(e, 'Id', String(nextp++)); },
      nextTrackId: () => trackId++,
      clipId: (s) => clipIds[s]++,
      retarget,
    };
    // A song that ran into the next still does; the last song stays the last.
    const placed = await placeSong(ctx, { title: source.title, key: '', after: flow ? 'flow' : 'stop', session: source.session }, S[k], { last, transpose: false, report });
    added.push(...holder.children);
    tempo = placed.tempo;
    locs.push(...placed.locs);
  } else {
    // ---- 3. the old song back, from the set as it was
    const block = copyBlock(source, S[k], { nextPointee: () => nextp++, nextTrack: () => trackId++, clipId: (n) => clipIds[n]++ }, shared);
    newTitle = block.group;
    added.push(...block.tracks);
    locs.push(...block.locs);
    tempo = block.tempo;
    ramp = block.ramp;
    into = block.into;
  }

  // The new tracks where the old song's were.
  tracks.children.splice(at, 0, ...added);
  // Each shared track's clips in time order (Live drops clips stored out of order).
  for (const s of SHARED) {
    const ev = find(shared[s], SEQ[shared[s].tag])!;
    ev.children.sort((a, b) => num(a, 'CurrentStart') - num(b, 'CurrentStart'));
  }
  setValue(ls, 'NextPointeeId', String(nextp));

  // ---- tempo (the songs before and after keep theirs) and locators
  writeTempo(root, S[k], newNext ?? Infinity, tempo, k === 0, ramp, into);
  if (source.from === 'backup') carryAutomation(root, source, S[k], newNext ?? Infinity);
  writeLocators(ls, locs);

  return {
    xml: serializeXml(root), copies, oldTitle: oldGroupName, newTitle, newSong: source.title, start: S[k],
    length: newNext === null ? Infinity : newNext - S[k], shift, starts, report,
  };
}

/**
 * Reads the new set back before anything is written: it reads, every song before the swap is where it
 * was and every one after moved by `shift`, the new song's locator is at the old one's start, there's one
 * group for the new song, every clip's sound file is (or will be) in the project, and no track has two
 * clips on top of each other.
 */
export function checkSwap(before: string, plan: SwapPlan, songs: SongSpan[], k: number, project: string, willCopy: Set<string>) {
  const fail = (why: string): never => { throw new Error(`Ablecon's check of the swapped set failed (${why}): nothing was changed`); };
  let root: XmlElement;
  try {
    root = parseXml(plan.xml);
  } catch (e) {
    return fail(`it didn't read back: ${(e as Error).message}`);
  }
  const locs = findAll(root, 'LiveSet/Locators/Locators/Locator').map((l) => ({ t: num(l, 'Time'), name: value(l, 'Name') }));
  const beforeLocs = findAll(parseXml(before), 'LiveSet/Locators/Locators/Locator').map((l) => ({ t: num(l, 'Time'), name: value(l, 'Name') }));
  songs.forEach((s, j) => {
    if (j === k) return;
    const was = beforeLocs.find((l) => Math.abs(l.t - s.start) < 1e-3 && l.name.includes(s.name));
    if (!was) return;
    const want = plan.starts[j];
    if (!locs.some((l) => l.name === was.name && Math.abs(l.t - want) < 1e-3)) fail(`"${was.name}" isn't at beat ${fnum(want)}`);
  });
  if (!locs.some((l) => Math.abs(l.t - plan.start) < 1e-3 && l.name.startsWith(plan.newSong))) fail(`no locator for "${plan.newSong}" at its start`);
  const tracks = find(root, 'LiveSet/Tracks')!;
  if (tracks.children.filter((t) => t.tag === 'GroupTrack' && nameOf(t) === plan.newTitle).length !== 1) fail(`there isn't one group for "${plan.newTitle}"`);
  if (plan.newTitle !== plan.oldTitle && tracks.children.some((t) => t.tag === 'GroupTrack' && nameOf(t) === plan.oldTitle)) fail(`"${plan.oldTitle}"'s group is still there`);
  const returns = tracks.children.filter((t) => t.tag === 'ReturnTrack').length;
  const uneven = tracks.children.find((t) => (find(t, 'DeviceChain/Mixer/Sends')?.children.length ?? returns) !== returns);
  if (uneven) fail(`"${nameOf(uneven)}" doesn't have one send knob for each return track, so Live wouldn't open it`);
  const ids = new Set(tracks.children.map((t) => attr(t, 'Id')));
  for (const t of tracks.children) {
    const g = groupIdOf(t);
    if (g && g !== '-1' && !ids.has(g)) fail(`"${nameOf(t)}" is in a group that isn't there`);
    const clips = clipsOf(t).map((c) => ({ a: num(c, 'CurrentStart'), e: num(c, 'CurrentEnd'), c }));
    for (let i = 1; i < clips.length; i++) {
      if (clips[i].a < clips[i - 1].a - 1e-9) fail(`"${nameOf(t)}"'s clips are out of order`);
      if (clips[i].a < clips[i - 1].e - 1e-3) fail(`two clips on top of each other on "${nameOf(t)}"`);
    }
    for (const { c } of clips) {
      const fr = find(c, 'SampleRef/FileRef');
      if (!fr) continue;
      const rel = value(fr, 'RelativePath');
      const p = find(fr, 'Path') ? value(fr, 'Path') : '';
      // In a project copied from another computer the full path is the old one; Live then looks in the project.
      const inside = path.join(project, rel);
      const file = p && !existsSync(p) && !willCopy.has(p) && rel && existsSync(inside) ? inside : p || inside;
      if (!existsSync(file) && !willCopy.has(file)) fail(`"${nameOf(t)}" uses ${path.basename(file)}, which isn't there`);
    }
  }
}

/**
 * Puts back a song that was taken out of the set (Session Builder's Remove): its block exactly as it
 * was in the set kept in the Backup folder (`source`), back where it was. Before the song that followed
 * it (by name), with that song and everything after it moved later by the block's length; or, if it was
 * the last song, after the song that was before it, the same distance after its STOP as before.
 * Writes nothing; checked like a swap (`checkSwap` with no song taken out).
 */
export function insertXml(xml: string, songs: SongSpan[], source: { xml: string; songs: SongSpan[]; index: number; title: string }): SwapPlan {
  const n = songs.length;
  const S = songs.map((s) => s.start);
  const b = source.songs[source.index];
  const bNext = source.songs[source.index + 1];
  const bPrev = source.songs[source.index - 1];
  let at: number;
  let length: number;
  let ni: number; // the first song that moves (n: none)
  if (bNext) {
    // The same song can be in a set twice (a reprise): then the one that still has the same song before it.
    const all = songs.flatMap((s, i) => (s.name === bNext.name ? [i] : []));
    const same = all.filter((i) => (bPrev ? songs[i - 1]?.name === bPrev.name : i === 0));
    if (all.length > 1 && same.length !== 1) throw new Error(`"${bNext.name}", the song that came after "${b.name}", is in the set more than once, so Ablecon can't tell where it goes`);
    ni = same[0] ?? all[0] ?? -1;
    if (ni < 0) throw new Error(`"${bNext.name}", the song that came after "${b.name}", isn't in the set any more, so Ablecon can't tell where it goes`);
    at = S[ni];
    length = bNext.start - b.start;
  } else {
    const pi = bPrev ? songs.findLastIndex((s) => s.name === bPrev.name) : -1; // (a reprise: the last one)
    if (pi < 0) throw new Error(`"${bPrev?.name ?? '?'}", the song before "${b.name}", isn't in the set any more, so Ablecon can't tell where it goes`);
    if (pi !== n - 1) throw new Error(`"${b.name}" was the last song, and "${bPrev.name}" isn't the last song any more`);
    at = songs[pi].end + (b.start - bPrev.end);
    length = Infinity;
    ni = n;
  }
  const starts = S.map((s, j) => (j >= ni ? s + length : s));
  const place: Placement[] = songs.map((s, j) => ({ start: starts[j], length: (j + 1 < n ? starts[j + 1] : Infinity) - starts[j] }));
  const moved = relayoutXml(xml, songs, place).xml;
  const root = parseXml(moved);
  const ls = find(root, 'LiveSet')!;
  const tracks = find(ls, 'Tracks')!;
  const shared: Record<string, XmlElement> = {};
  for (const s of SHARED) {
    const t = tracks.children.find((x) => nameOf(x) === s && SEQ[x.tag]);
    if (!t) throw new Error(`the set has no ${s} track: this only works on sets Build Sundays made`);
    shared[s] = t;
  }
  let nextp = Number(value(ls, 'NextPointeeId'));
  let trackId = Math.max(...tracks.children.map((t) => Number(attr(t, 'Id')))) + 1;
  const clipIds: Record<string, number> = {};
  for (const s of SHARED) clipIds[s] = Math.max(-1, ...clipsOf(shared[s]).map((c) => Number(attr(c, 'Id')))) + 1;
  // Where its tracks go: before the next song's group, else after the song before's.
  const orig = find(parseXml(xml), 'LiveSet/Tracks')!;
  let pos = tracks.children.length;
  if (bNext) {
    const g = songGroup(orig, S[ni], songs[ni].name)[0];
    pos = tracks.children.findIndex((t) => attr(t, 'Id') === attr(g, 'Id'));
  } else {
    const members = songGroup(orig, songs[n - 1].start, songs[n - 1].name).map((t) => attr(t, 'Id'));
    pos = Math.max(...tracks.children.map((t, i) => (members.includes(attr(t, 'Id')) ? i : -1))) + 1;
  }
  const block = copyBlock(source, at, { nextPointee: () => nextp++, nextTrack: () => trackId++, clipId: (s) => clipIds[s]++ }, shared);
  // Remove leaves the song's tracks in the set, empty: they make way for the song's own, where they are.
  const same = tracks.children.filter((t) => t.tag === 'GroupTrack' && nameOf(t) === block.group);
  for (const g of same) {
    const members = membersOf(tracks, g);
    if (members.some((t) => clipsOf(t).length)) throw new Error(`"${block.group}" is already in the set`);
    pos = tracks.children.indexOf(g);
    tracks.children = tracks.children.filter((t) => !members.includes(t));
  }
  tracks.children.splice(pos, 0, ...block.tracks);
  for (const s of SHARED) {
    const ev = find(shared[s], SEQ[shared[s].tag])!;
    ev.children.sort((x, y) => num(x, 'CurrentStart') - num(y, 'CurrentStart'));
  }
  setValue(ls, 'NextPointeeId', String(nextp));
  writeTempo(root, at, at + length, block.tempo, ni === 0, block.ramp, block.into);
  carryAutomation(root, source, at, at + length);
  writeLocators(ls, block.locs);
  return { xml: serializeXml(root), copies: [], oldTitle: '', newTitle: block.group, newSong: source.title, start: at, length, shift: length === Infinity ? 0 : length, starts, report: [] };
}

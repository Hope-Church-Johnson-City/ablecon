// Session Builder's Join, Move, Remove and gap changes, by editing the saved Live set (.als).
//
// The arrangement is cut into blocks, one per song: from its locator to the next song's locator (the
// last runs to the end). Everything in the set belongs to the block it starts in: arrangement clips on
// every track, locators, and automation points (tempo, time signature, any track's automation). A
// change is a new layout of the blocks: each kept block goes to a new start, keeping what's inside it
// in the same place relative to its start, and a removed block's contents are taken out.
//
// So that a song carries its own tempo (and any other automated value) wherever it goes, each block
// gets an automation point at its start with the value it had there, and one at its end with the value
// just before the next song; points already at a song's start are shared out (the first of a step to
// the song before, the last to the song). Only numbers change in the file, apart from points and
// locators added or taken out, and clips of a removed song. Separate is in src/alsedit.ts.

import { gunzipSync, gzipSync } from 'node:zlib';
import { attrNum, fmt, tags, type Num, type Tag } from './alsedit.ts';
import { clearShared, endingOf, type JoinCut } from './joinsong.ts';
import { decode } from './xmltree.ts';

const eps = 1e-6;
/** A clip starting a hair before its song (a Guide clip at 981.99996 for a song at 982) is that song's. */
const near = 1e-3;
const STOP = /^(stop|--)$/i;

/** A song as Ablecon reads it from Live: its locator, and where it stops (its STOP, or the next song). */
export interface SongSpan {
  name: string;
  start: number;
  end: number; // its STOP marker, or the next song's start when it runs straight on
  stopAtEnd: boolean;
}

export type Change =
  | { do: 'join'; song: number } // song (index in arrangement order) runs straight on from the one before
  | { do: 'move'; song: number; by: -1 | 1 } // swap with the song before (-1) or after (1)
  | { do: 'remove'; song: number }
  | { do: 'gap'; song: number; beats: number }; // the silence before the song, longer (+) or shorter (-)

/** Where a block goes: null when it's taken out. `length` is Infinity for the last block. */
export type Placement = { start: number; length: number } | null;

export interface RelayoutReport {
  change: Change;
  clipsMoved: number;
  clipsRemoved: number;
  locatorsRemoved: string[];
  pointsAdded: number; // automation points added at song starts and ends
  pointsRemoved: number;
  starts: Array<{ name: string; from: number; to: number | null }>; // each song's locator, before and after
  joined?: JoinCut; // a join at the first song's Ending: what was cut off, to put back when they're separated
}

// ---- reading the parts of the set that move ---------------------------------------------------

export interface ClipPart {
  track: number;
  trackName: string;
  time: Num;
  start: Num | null;
  end: Num | null;
  from: number; // the clip's text, from the start of its line
  to: number;
  list: number; // which track's clip list it's in (see Parsed.clipLists)
}

export interface LocatorPart {
  time: number;
  name: string;
  from: number;
  to: number;
}

export interface EventPart {
  kind: string;
  time: number;
  value: number;
  id: number;
  text: string; // the event's own tag
  seq: number;
}

export interface EnvelopePart {
  events: EventPart[];
  inner: { from: number; to: number }; // between <Events> and </Events>
  indent: string; // of the events
  closeIndent: string;
}

export interface Parsed {
  clips: ClipPart[];
  clipLists: Array<{ from: number; to: number; track: number; trackName: string }>; // each track's arrangement clips, between <Events> and </Events>
  locators: LocatorPart[];
  locatorList: { from: number; to: number } | null; // from the first locator's line to the last one's end
  envelopes: EnvelopePart[];
  transport: Num[];
}

/**
 * Where an element's text starts: with its line's newline and indent when it starts the line (as Live
 * writes sets), else at its own "<" (a set written by Build Sundays, before Live saves it, has several
 * elements on a line: taking the line would take its neighbours too).
 */
const lineStart = (xml: string, at: number) => {
  const nl = xml.lastIndexOf('\n', at - 1);
  return /^[ \t]*$/.test(xml.slice(nl + 1, at)) ? nl : at;
};
const indentOf = (xml: string, at: number) => {
  const nl = xml.lastIndexOf('\n', at - 1);
  const s = xml.slice(nl + 1, at);
  return /^[ \t]*$/.test(s) ? s : '';
};

export function parse(xml: string): Parsed {
  const stack: Tag[] = [];
  const inside = (name: string) => stack.some((t) => t.name === name);
  const parentIs = (...names: string[]) => names.every((n, i) => stack[stack.length - names.length + i]?.name === n);
  const out: Parsed = { clips: [], clipLists: [], locators: [], locatorList: null, envelopes: [], transport: [] };
  let list: { tag: Tag; index: number } | null = null;
  let track = -1;
  let trackName = '';
  let clip: (Omit<ClipPart, 'to'> & { tag: Tag }) | null = null;
  let locator: (Omit<LocatorPart, 'to'> & { tag: Tag }) | null = null;
  let envelope: (EnvelopePart & { tag: Tag }) | null = null;
  let seq = 0;
  for (const tag of tags(xml)) {
    if (tag.closing) {
      const open = stack.pop();
      if (clip && open === clip.tag) {
        const { tag: _t, ...c } = clip;
        out.clips.push({ ...c, to: tag.end });
        clip = null;
      }
      if (list && open === list.tag) {
        out.clipLists[list.index].to = tag.start;
        list = null;
      }
      if (locator && open === locator.tag) {
        const { tag: _t, ...l } = locator;
        out.locators.push({ ...l, to: tag.end });
        locator = null;
      }
      if (envelope && open === envelope.tag) {
        envelope.inner.to = tag.start;
        envelope.closeIndent = indentOf(xml, tag.start);
        const { tag: _t, ...e } = envelope;
        out.envelopes.push(e);
        envelope = null;
      }
      continue;
    }
    if (parentIs('LiveSet', 'Tracks') && /Track$/.test(tag.name)) track++;
    if (tag.name === 'EffectiveName' && parentIs('Name') && stack.length >= 2 && /Track$/.test(stack[stack.length - 2].name)) {
      const name = /Value="([^"]*)"/.exec(tag.attrs)?.[1];
      if (name !== undefined) trackName = decode(name);
    }
    if (tag.name === 'Events' && !tag.selfClosing && !clip && !inside('ClipSlot') && !inside('GroovePool')
      && (parentIs('ArrangerAutomation') || parentIs('ClipAutomation'))) {
      list = { tag, index: out.clipLists.length };
      out.clipLists.push({ from: tag.end, to: -1, track, trackName });
    }
    if ((tag.name === 'AudioClip' || tag.name === 'MidiClip') && !clip && list && stack[stack.length - 1] === list.tag) {
      const time = attrNum(xml, tag, 'Time');
      if (time) clip = { tag, track, trackName, time, start: null, end: null, from: lineStart(xml, tag.start), list: list.index };
    } else if (clip && stack[stack.length - 1] === clip.tag && (tag.name === 'CurrentStart' || tag.name === 'CurrentEnd')) {
      const v = attrNum(xml, tag, 'Value');
      if (tag.name === 'CurrentStart') clip.start = v;
      else clip.end = v;
    }
    if (tag.name === 'Locator' && parentIs('LiveSet', 'Locators', 'Locators')) {
      locator = { tag, time: NaN, name: '', from: lineStart(xml, tag.start) };
    } else if (locator && parentIs('Locator') && tag.name === 'Time') {
      locator.time = attrNum(xml, tag, 'Value')?.value ?? NaN;
    } else if (locator && parentIs('Locator') && tag.name === 'Name') {
      locator.name = decode(/Value="([^"]*)"/.exec(tag.attrs)?.[1] ?? '');
    }
    if (tag.name === 'Events' && !tag.selfClosing && parentIs('AutomationEnvelope', 'Automation') && inside('AutomationEnvelopes')
      && !inside('AudioClip') && !inside('MidiClip')) {
      envelope = { tag, events: [], inner: { from: tag.end, to: -1 }, indent: '', closeIndent: '' };
    } else if (envelope && stack[stack.length - 1] === envelope.tag && /Event$/.test(tag.name)) {
      const time = attrNum(xml, tag, 'Time');
      const value = attrNum(xml, tag, 'Value');
      if (time) {
        if (!envelope.events.length) envelope.indent = indentOf(xml, tag.start);
        envelope.events.push({
          kind: tag.name, time: time.value, value: value?.value ?? (/Value="true"/.test(tag.attrs) ? 1 : 0),
          id: Number(/Id="(\d+)"/.exec(tag.attrs)?.[1] ?? 0), text: xml.slice(tag.start, tag.end), seq: seq++,
        });
      }
    }
    if ((tag.name === 'LoopStart' || tag.name === 'CurrentTime') && parentIs('LiveSet', 'Transport')) {
      const v = attrNum(xml, tag, 'Value');
      if (v) out.transport.push(v);
    }
    if (!tag.selfClosing) stack.push(tag);
  }
  if (out.locators.length) out.locatorList = { from: out.locators[0].from, to: out.locators[out.locators.length - 1].to };
  return out;
}

// ---- the new layout ---------------------------------------------------------------------------

/** Where a song's music ends: where its Sections, click and guide clips have all finished, else its STOP. */
export function musicEnds(xml: string, songs: SongSpan[], sectionsTrack = 'Sections'): number[] {
  const { clips } = parse(xml);
  const sections = sectionsTrack.trim().toLowerCase();
  return songs.map((s, k) => {
    const next = songs[k + 1]?.start ?? Infinity;
    const mine = clips.filter((c) => c.time.value >= s.start - near && c.time.value < next - near && c.end);
    // The tracks every song shares: Sections, click and guide. The next song can't start before all
    // of them have finished (they'd be on top of each other); stems can ring on.
    const shared = (n: string) => (sections && n === sections) || n.includes('click') || n.includes('guide');
    const found = mine.filter((c) => shared(c.trackName.trim().toLowerCase())).map((c) => c.end!.value);
    return found.length ? Math.min(Math.max(...found), s.end) : s.end;
  });
}

/** Rounds `start` up so the block moves by whole bars (its bar lines stay on Live's grid). */
const onBar = (start: number, oldStart: number, bar: number) => oldStart + Math.ceil((start - oldStart) / bar - eps) * bar;

/**
 * Where each song's block goes for a change. Songs are in arrangement order. `musicEnd`: where each song's music
 * ends, or for a join, where the next one comes in. Throws, in words for
 * Jeremy, when the change can't be made (e.g. moving a song that runs into another).
 */
export function planChange(songs: SongSpan[], change: Change, musicEnd: number[], bar = 4): Placement[] {
  const n = songs.length;
  const k = change.song;
  const name = (i: number) => `"${songs[i]?.name}"`;
  if (!(k >= 0 && k < n)) throw new Error('no such song');
  const alone = (i: number) => (i === 0 || songs[i - 1].stopAtEnd) && (songs[i].stopAtEnd || i === n - 1);
  const notAlone = (i: number) =>
    new Error(i > 0 && !songs[i - 1].stopAtEnd
      ? `${name(i - 1)} runs straight into ${name(i)}: separate them first`
      : `${name(i)} runs straight into ${name(i + 1)}: separate them first`);
  // The set's shape: each song's length to its STOP, and the gap after it.
  const content = songs.map((s) => s.end - s.start);
  const gaps = songs.map((s, i) => (i < n - 1 ? songs[i + 1].start - s.end : 0));
  let order = songs.map((_, i) => i);
  let snap = true; // keep moved songs on whole bars
  switch (change.do) {
    case 'join':
      if (k === 0) throw new Error(`${name(0)} is the first song`);
      if (!songs[k - 1].stopAtEnd) throw new Error(`${name(k - 1)} already runs straight into ${name(k)}`);
      content[k - 1] = musicEnd[k - 1] - songs[k - 1].start;
      gaps[k - 1] = 0;
      snap = false; // exactly at the Ending (or where the music ends), as multitrack sets have it
      break;
    case 'move': {
      const j = k + change.by;
      if (j < 0 || j >= n) throw new Error(`${name(k)} is already the ${change.by < 0 ? 'first' : 'last'} song`);
      if (!alone(k)) throw notAlone(k);
      if (!alone(j)) throw notAlone(j);
      // Moved up, the last song would play straight into the one behind it.
      if (Math.max(k, j) === n - 1 && !songs[n - 1].stopAtEnd) throw new Error(`${name(n - 1)} is the last song and has no STOP after it: add a locator called STOP where it ends, save the set in Live, and try again`);
      [order[k], order[j]] = [order[j], order[k]];
      break;
    }
    case 'remove':
      if (!alone(k)) throw notAlone(k);
      if (n === 1) throw new Error(`${name(k)} is the only song`);
      order = order.filter((i) => i !== k);
      gaps.splice(k === n - 1 ? k - 1 : k, 1);
      content.splice(k, 1, NaN); // (not used: the block is taken out)
      break;
    case 'gap': {
      if (k === 0) throw new Error(`${name(0)} is the first song`);
      if (!songs[k - 1].stopAtEnd) throw new Error(`${name(k - 1)} runs straight into ${name(k)}: there's no gap`);
      gaps[k - 1] = Math.max(0, gaps[k - 1] + change.beats);
      snap = false; // the change itself is in whole bars
      break;
    }
  }
  // Gaps stay where they are in the set (after a removal, the gap after the removed song goes).
  const place: Placement[] = songs.map(() => null);
  let start = songs[0].start;
  order.forEach((b, p) => {
    if (snap) start = onBar(start, songs[b].start, bar);
    const next = p < order.length - 1 ? start + content[b] + gaps[p] : Infinity;
    place[b] = { start, length: next - start };
    start = next;
  });
  // The lengths now run to the next block's (rounded) start.
  order.forEach((b, p) => {
    if (p < order.length - 1) place[b] = { start: place[b]!.start, length: place[order[p + 1]]!.start - place[b]!.start };
  });
  return place;
}

/** Applies a layout to the set's text. `dropLocator` says which locators go (e.g. the STOP a join takes out). */
export function relayoutXml(
  xml: string,
  songs: SongSpan[],
  place: Placement[],
  dropLocator: (block: number, offset: number, name: string) => boolean = () => false,
): { xml: string; report: Omit<RelayoutReport, 'change' | 'starts'> } {
  const parsed = parse(xml);
  const S = songs.map((s) => s.start);
  const n = S.length;
  const blockOf = (t: number) => {
    if (t < S[0] - eps) return -1; // before the first song: stays
    let b = 0;
    while (b + 1 < n && t >= S[b + 1] - eps) b++;
    return b;
  };
  /** The new time for something at `t` in block `b`, or null when it goes. */
  const map = (b: number, t: number, clip = false): number | null => {
    if (b < 0) return t;
    const p = place[b];
    if (!p) return null;
    const offset = t - S[b];
    if (!clip && offset > p.length + eps) return null; // a block made shorter (a join's STOP and gap)
    return p.start + offset;
  };

  const edits: Array<{ from: number; to: number; text: string }> = [];
  const set = (num: Num, v: number) => edits.push({ from: num.from, to: num.to, text: fmt(v) });

  // Clips: each track's list is written again in time order (Live drops clips stored out of order).
  let clipsMoved = 0;
  let clipsRemoved = 0;
  const after: Array<{ track: number; name: string; start: number; end: number }> = [];
  const lists = parsed.clipLists.map(() => [] as Array<{ start: number; text: string }>);
  for (const c of parsed.clips) {
    const b = blockOf(c.time.value + near);
    const t = map(b, c.time.value, true);
    if (t === null) {
      clipsRemoved++;
      continue;
    }
    const d = t - c.time.value;
    let text = xml.slice(c.from, c.to);
    if (Math.abs(d) > eps) {
      // The clip's own Time, CurrentStart and CurrentEnd (positions within its text), from the end.
      const nums = [c.time, c.start, c.end].filter((x): x is Num => !!x).sort((x, y) => y.from - x.from);
      for (const n of nums) text = text.slice(0, n.from - c.from) + fmt(n.value + d) + text.slice(n.to - c.from);
      clipsMoved++;
    }
    const start = (c.start?.value ?? c.time.value) + d;
    lists[c.list].push({ start, text });
    after.push({ track: c.track, name: c.trackName, start, end: (c.end?.value ?? c.time.value) + d });
  }
  parsed.clipLists.forEach((l, i) => {
    const mine = parsed.clips.filter((c) => c.list === i);
    if (!mine.length) return;
    const from = mine[0].from;
    const to = mine[mine.length - 1].to;
    const sorted = [...lists[i]].sort((a, b) => a.start - b.start);
    edits.push({ from, to, text: sorted.map((x) => x.text).join('') });
  });
  // Never two clips on top of each other on one track.
  after.sort((a, b) => a.track - b.track || a.start - b.start);
  for (let i = 1; i < after.length; i++) {
    const a = after[i - 1];
    const b = after[i];
    if (a.track === b.track && b.start < a.end - 1e-3) {
      throw new Error(`that would put two clips on top of each other on "${b.name}" (at beat ${Math.round(b.start * 100) / 100})`);
    }
  }

  // Locators: rewritten in time order.
  const locatorsRemoved: string[] = [];
  if (parsed.locatorList) {
    const kept: Array<{ time: number; text: string }> = [];
    for (const l of parsed.locators) {
      const b = blockOf(l.time);
      const t = b >= 0 && dropLocator(b, l.time - S[b], l.name) ? null : map(b, l.time);
      if (t === null) {
        locatorsRemoved.push(l.name);
        continue;
      }
      const text = xml.slice(l.from, l.to);
      kept.push({ time: t, text: Math.abs(t - l.time) < eps ? text : text.replace(/<Time Value="[^"]*" \/>/, `<Time Value="${fmt(t)}" />`) });
    }
    kept.sort((a, b) => a.time - b.time);
    edits.push({ from: parsed.locatorList.from, to: parsed.locatorList.to, text: kept.map((k) => k.text).join('') });
  }

  // Automation.
  let pointsAdded = 0;
  let pointsRemoved = 0;
  for (const env of parsed.envelopes) {
    if (!env.events.length) continue;
    if (new Set(env.events.map((e) => e.value)).size <= 1) continue; // never changes: nothing to carry
    const ev = [...env.events].sort((a, b) => a.time - b.time || a.seq - b.seq);
    const stepped = ev[0].kind !== 'FloatEvent';
    const valueAt = (t: number, side: 'before' | 'after'): number | null => {
      const at = ev.filter((e) => Math.abs(e.time - t) < eps);
      if (at.length) return side === 'before' ? at[0].value : at[at.length - 1].value;
      const before = [...ev].reverse().find((e) => e.time < t);
      const next = ev.find((e) => e.time > t);
      if (!before) return next ? next.value : null;
      if (!next || stepped) return before.value;
      return before.value + ((next.value - before.value) * (t - before.time)) / (next.time - before.time);
    };
    // Which block each point belongs to: by time; at a song's start, a step's first point is the end
    // of the song before and its last the start of this one.
    const owner = new Map<EventPart, number>();
    for (const e of ev) owner.set(e, blockOf(e.time));
    const cutShort = (b: number) => !!place[b] && place[b]!.length < S[b + 1] - S[b] - eps;
    const added: Array<{ block: number; end: boolean; value: number; kind: string }> = [];
    for (let b = 0; b < n; b++) {
      const at = ev.filter((e) => Math.abs(e.time - S[b]) < eps);
      if (b > 0 && at.length >= 2) at.slice(0, -1).forEach((e) => owner.set(e, b - 1));
      // A song made shorter (a join, a smaller gap) ends with the value it has at its new end: what came
      // in the part cut off, such as the next song's tempo or a fade-out, goes with that part.
      const newEnd = b > 0 && cutShort(b - 1) ? S[b - 1] + place[b - 1]!.length : null;
      const endValue = valueAt(newEnd ?? S[b], 'before');
      const startValue = valueAt(S[b], 'after');
      if (b > 0 && (at.length < 2 || newEnd !== null) && endValue !== null) added.push({ block: b - 1, end: true, value: endValue, kind: ev[0].kind });
      if (!at.length && startValue !== null) added.push({ block: b, end: false, value: startValue, kind: ev[0].kind });
    }
    // The last song, when others now come after it: it keeps its last value to its new end. Without a point
    // there, Live glides from its last point to the next song's first one, all through the song.
    const last = place[n - 1];
    if (last && Number.isFinite(last.length)) {
      const end = S[n - 1] + last.length;
      const value = valueAt(end, 'before');
      if (value !== null && !ev.some((e) => Math.abs(e.time - end) < eps)) added.push({ block: n - 1, end: true, value, kind: ev[0].kind });
    }
    const out: Array<{ time: number; pos: number; seq: number; text: string }> = [];
    const pos = (b: number) => (b < 0 ? -1 : place[b] ? place[b]!.start : Infinity);
    for (const e of ev) {
      const b = owner.get(e)!;
      const endOf = b >= 0 && place[b] && Math.abs(e.time - S[b + 1]) < eps; // a point that ends its block
      let t = map(b, e.time);
      if (endOf && cutShort(b)) t = null;
      else if (endOf && place[b]) t = place[b]!.start + place[b]!.length; // a song made shorter keeps its end
      if (t === null || !Number.isFinite(t)) {
        pointsRemoved++;
        continue;
      }
      out.push({ time: t, pos: pos(b), seq: e.seq, text: Math.abs(t - e.time) < eps ? e.text : e.text.replace(/Time="[^"]*"/, `Time="${fmt(t)}"`) });
    }
    let id = Math.max(...ev.map((e) => e.id)) + 1;
    for (const a of added) {
      const p = place[a.block];
      if (!p) continue;
      const t = a.end ? p.start + p.length : p.start;
      if (!Number.isFinite(t)) continue;
      const value = a.kind === 'BoolEvent' ? (a.value ? 'true' : 'false') : fmt(a.value);
      out.push({ time: t, pos: p.start, seq: a.end ? 1e9 : -1, text: `<${a.kind} Id="${id++}" Time="${fmt(t)}" Value="${value}" />` });
      pointsAdded++;
    }
    out.sort((a, b) => a.time - b.time || a.pos - b.pos || a.seq - b.seq);
    edits.push({ from: env.inner.from, to: env.inner.to, text: out.map((o) => `\n${env.indent}${o.text}`).join('') + `\n${env.closeIndent}` });
  }

  // The playhead and loop start follow their song (to the first song's start if it was taken out).
  for (const v of parsed.transport) {
    const b = blockOf(v.value);
    const t = map(b, v.value, true);
    set(v, t ?? songs[0].start);
  }

  edits.sort((a, b) => b.from - a.from || b.to - a.to);
  let text = xml;
  for (const e of edits) text = text.slice(0, e.from) + e.text + text.slice(e.to);
  return { xml: text, report: { clipsMoved, clipsRemoved, locatorsRemoved, pointsAdded, pointsRemoved } };
}

/** Makes a change to the set's text: plans the layout, applies it, and says what happened. */
export function changeXml(xml: string, songs: SongSpan[], change: Change, opts: { sectionsTrack?: string; bar?: number } = {}) {
  const sorted = [...songs].sort((a, b) => a.start - b.start);
  const ends = musicEnds(xml, sorted, opts.sectionsTrack);
  const joinedFrom = change.do === 'join' ? change.song - 1 : -1;
  // A join: at the first song's Ending, as Build Sundays does it (src/joinsong.ts).
  const first = sorted[joinedFrom];
  const cut = first?.stopAtEnd && sorted[change.song] ? endingOf(xml, sorted, joinedFrom, opts.sectionsTrack) : null;
  if (cut !== null) ends[joinedFrom] = cut;
  const place = planChange(sorted, change, ends, opts.bar ?? 4);
  const joined = cut === null ? undefined : { cut, stop: first.end, next: sorted[change.song].start };
  if (joined) xml = clearShared(xml, first.start, joined.cut, joined.next, opts.sectionsTrack);
  const drop = (b: number, _offset: number, name: string) => b === joinedFrom && STOP.test(name.trim());
  const { xml: out, report } = relayoutXml(xml, sorted, place, drop);
  const starts = sorted.map((s, i) => ({ name: s.name, from: s.start, to: place[i]?.start ?? null }));
  return { xml: out, report: { change, starts, ...report, ...(joined ? { joined } : {}) } as RelayoutReport };
}

/** The same, on a .als file's bytes (gzipped XML). */
export function changeAls(als: Buffer, songs: SongSpan[], change: Change, opts: { sectionsTrack?: string; bar?: number } = {}) {
  const { xml, report } = changeXml(gunzipSync(als).toString('utf8'), songs, change, opts);
  return { als: gzipSync(Buffer.from(xml, 'utf8')), report };
}

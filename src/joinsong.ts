// Join: where the next song starts, and what gives way to it. As in the sets Build Sundays makes, it
// starts where the song before's Ending section starts: from there the tracks the songs share (Sections,
// click, guide) are the next song's, and the first song's stems ring on under it. A song without an
// Ending is followed where its music ends (relayout.ts musicEnds).
//
// What is cut off (the Ending's section name, click and guide, with any automation and markers there) is
// put back from the set as it was, kept in the Backup folder, when the two are separated again.

import { gunzipSync, gzipSync } from 'node:zlib';
import { fmt, separateXml, type SeparateReport } from './alsedit.ts';
import { parse, type ClipPart, type EventPart, type SongSpan } from './relayout.ts';
import { clipPiece } from './sectionedit.ts';
import { decode } from './xmltree.ts';

const eps = 1e-6;
const near = 1e-3; // clips end a hair before or after the beat
const STOP = /^(stop|--)$/i;

/** Where a join cut the first song, in beats of the set as it was before (its backup). */
export interface JoinCut {
  cut: number; // where the Ending started, and the next song now starts
  stop: number; // the first song's STOP
  next: number; // where the next song started
}

/** The tracks every song shares: Sections, click and guide. */
const isShared = (track: string, sectionsTrack: string) => {
  const n = track.trim().toLowerCase();
  const sections = sectionsTrack.trim().toLowerCase();
  return (!!sections && n === sections) || n.includes('click') || n.includes('guide');
};
const startOf = (c: ClipPart) => c.start?.value ?? c.time.value;
const endOf = (c: ClipPart) => c.end?.value ?? startOf(c);
const nameOf = (xml: string, c: ClipPart) => decode(/<Name Value="([^"]*)"/.exec(xml.slice(c.end?.to ?? c.from, c.to))?.[1] ?? '');
const isEnding = (name: string) => name.trim().toLowerCase().startsWith('ending');

/** Where song `k`'s (last) Ending section starts: a clip on the Sections track, else a locator. Null: it has none. */
export function endingOf(xml: string, songs: SongSpan[], k: number, sectionsTrack = 'Sections'): number | null {
  const { clips, locators } = parse(xml);
  const inSong = (t: number) => t > songs[k].start + near && t < songs[k].end - near;
  const sections = sectionsTrack.trim().toLowerCase();
  const found = clips.filter((c) => sections && c.trackName.trim().toLowerCase() === sections && isEnding(nameOf(xml, c))).map(startOf).filter(inSong);
  const times = found.length ? found : locators.filter((l) => isEnding(l.name)).map((l) => l.time).filter(inSong);
  return times.length ? Math.max(...times) : null;
}

/** Writes some tracks' clip lists again, each in time order (Live drops clips stored out of order). */
function writeLists(xml: string, lists: Map<number, Array<{ start: number; text: string }>>): string {
  const parsed = parse(xml);
  let out = xml;
  for (const i of [...lists.keys()].sort((a, b) => parsed.clipLists[b].from - parsed.clipLists[a].from)) {
    const mine = parsed.clips.filter((c) => c.list === i);
    const from = mine[0]?.from ?? parsed.clipLists[i].from;
    const to = mine[mine.length - 1]?.to ?? from;
    out = out.slice(0, from) + lists.get(i)!.sort((a, b) => a.start - b.start).map((x) => x.text).join('') + out.slice(to);
  }
  return out;
}

/** The shared tracks from `cut` to `next` made empty: clips there go, clips running into it end at `cut`. */
export function clearShared(xml: string, start: number, cut: number, next: number, sectionsTrack = 'Sections'): string {
  const { clips, clipLists } = parse(xml);
  const lists = new Map<number, Array<{ start: number; text: string }>>();
  clipLists.forEach((l, i) => {
    if (!isShared(l.trackName, sectionsTrack)) return;
    const mine = clips.filter((c) => c.list === i);
    if (!mine.some((c) => startOf(c) >= start - near && startOf(c) < next - near && endOf(c) > cut + near)) return;
    lists.set(i, mine.flatMap((c) => {
      const s = startOf(c);
      const text = xml.slice(c.from, c.to);
      if (s < start - near || s >= next - near || endOf(c) <= cut + near) return [{ start: s, text }];
      return s >= cut - near ? [] : [{ start: s, text: clipPiece(text, c, s, cut, s, null) }];
    }));
  });
  return writeLists(xml, lists);
}

const same = (a: string, b: string) => {
  const plain = (t: string) => t.replace(/\s+/g, ' ').replace(/^\s*(<(?:Audio|Midi)Clip\b[^>]*?) Id="[^"]*"/, '$1').trim();
  return plain(a) === plain(b);
};

/** Separates two songs Ablecon joined at the first one's Ending, with that Ending back as it was in `old`. */
export function unjoinXml(xml: string, at: number, old: string, was: JoinCut, sectionsTrack = 'Sections'): { xml: string; report: SeparateReport } {
  const shift = was.next - was.cut;
  const done = separateXml(xml, { at, stopAt: at + (was.stop - was.cut), shift });
  let out = done.xml;
  const then = parse(old);

  // Section names, click and guide.
  const now = parse(out);
  const lists = new Map<number, Array<{ start: number; text: string }>>();
  const nth = (lanes: typeof now.clipLists, i: number) => lanes.slice(0, i).filter((l) => l.trackName === lanes[i].trackName).length;
  then.clipLists.forEach((l, i) => {
    if (!isShared(l.trackName, sectionsTrack)) return;
    const back = then.clips.filter((c) => c.list === i && startOf(c) < was.next - near && endOf(c) > was.cut + near);
    const to = now.clipLists.findIndex((m, j) => m.trackName === l.trackName && nth(now.clipLists, j) === nth(then.clipLists, i));
    if (!back.length || to < 0) return;
    const mine = now.clips.filter((c) => c.list === to);
    const list = mine.map((c) => ({ start: startOf(c), text: out.slice(c.from, c.to) }));
    let id = Math.max(-1, ...mine.map((c) => Number(/\bId="(\d+)"/.exec(out.slice(c.from, c.to))?.[1] ?? 0))) + 1;
    for (const c of back) {
      const text = old.slice(c.from, c.to);
      const s = startOf(c);
      const e = Math.min(endOf(c), was.next);
      if (s < was.cut - near) {
        // Cut in two by the join: made one clip again when its first part is as the join left it.
        const j = mine.findIndex((m) => Math.abs(startOf(m) - (at - was.cut + s)) < near && Math.abs(endOf(m) - at) < near);
        if (j >= 0 && same(list[j].text, clipPiece(text, c, s, was.cut, startOf(mine[j]), null))) {
          const own = Number(/\bId="(\d+)"/.exec(list[j].text)?.[1] ?? 0);
          list[j].text = clipPiece(text, c, s, e, startOf(mine[j]), own);
          continue;
        }
      }
      const from = Math.max(s, was.cut);
      list.push({ start: at + (from - was.cut), text: clipPiece(text, c, from, e, at + (from - was.cut), id++) });
    }
    lists.set(to, list);
  });
  out = writeLists(out, lists);

  // Automation there (the same lane by its target): only where something changed.
  const lane = (text: string, from: number) => [...text.slice(Math.max(0, from - 2000), from).matchAll(/<PointeeId Value="(\d+)"/g)].at(-1)?.[1] ?? null;
  const order = (ev: EventPart[]) => [...ev].sort((a, b) => a.time - b.time || a.seq - b.seq);
  const edits: Array<{ from: number; to: number; text: string }> = [];
  for (const env of parse(out).envelopes) {
    const id = lane(out, env.inner.from);
    const from = id && then.envelopes.find((e) => lane(old, e.inner.from) === id);
    if (!from || !env.events.length || !from.events.length || env.events[0].kind !== from.events[0].kind) continue;
    const gone = order(from.events).filter((e) => e.time >= was.cut - eps && e.time < was.next - eps);
    if (!gone.length) continue;
    const ev = order(env.events);
    const end = at + shift;
    const atEnd = ev.filter((e) => Math.abs(e.time - end) < eps);
    const last = gone[gone.length - 1];
    const next = order(from.events).find((e) => e.time >= was.next - eps);
    const glide = next && last.kind === 'FloatEvent'
      ? last.value + ((next.value - last.value) * (was.next - last.time)) / (next.time - last.time) : last.value;
    const value = (v: number) => (last.kind === 'BoolEvent' ? String(!!v) : fmt(v));
    let n = Math.max(...ev.map((e) => e.id)) + 1;
    const put = (time: number, v: number) => `<${last.kind} Id="${n++}" Time="${fmt(time)}" Value="${value(v)}" />`;
    const lines = [
      ...ev.filter((e) => e.time < at - eps).map((e) => e.text), // (points at the join itself went along with the next song)
      ...gone.map((e) => e.text.replace(/\bId="[^"]*"/, () => `Id="${n++}"`).replace(/Time="[^"]*"/, `Time="${fmt(at + (e.time - was.cut))}"`)),
      put(end, glide),
      ...(atEnd.length ? [atEnd[atEnd.length - 1].text] : []),
      ...ev.filter((e) => e.time > end + eps).map((e) => e.text),
    ];
    edits.push({ from: env.inner.from, to: env.inner.to, text: lines.map((l) => `\n${env.indent}${l}`).join('') + `\n${env.closeIndent}` });
  }
  edits.sort((a, b) => b.from - a.from);
  for (const e of edits) out = out.slice(0, e.from) + e.text + out.slice(e.to);

  // Markers there (a section's name, a note).
  const marks = then.locators.filter((l) => l.time >= was.cut - eps && l.time < was.next - eps && !STOP.test(l.name.trim()));
  if (marks.length) {
    const here = parse(out).locators;
    let id = Math.max(0, ...[...out.matchAll(/<Locator Id="(\d+)"/g)].map((m) => Number(m[1]))) + 1;
    const all = [...here.map((l) => ({ time: l.time, text: out.slice(l.from, l.to) })), ...marks.map((l) => {
      const time = at + (l.time - was.cut);
      return { time, text: old.slice(l.from, l.to).replace(/<Locator Id="\d+"/, `<Locator Id="${id++}"`).replace(/<Time Value="[^"]*" \/>/, `<Time Value="${fmt(time)}" />`) };
    })].sort((a, b) => a.time - b.time);
    out = out.slice(0, here[0].from) + all.map((l) => l.text).join('') + out.slice(here[here.length - 1].to);
  }

  // Never two clips on top of each other on one track.
  const clips = parse(out).clips.sort((a, b) => a.list - b.list || startOf(a) - startOf(b));
  for (let i = 1; i < clips.length; i++) {
    if (clips[i].list === clips[i - 1].list && startOf(clips[i]) < endOf(clips[i - 1]) - near) {
      throw new Error(`the first song's Ending doesn't fit back in: two clips would be on top of each other on "${clips[i].trackName}" (at beat ${Math.round(startOf(clips[i]) * 100) / 100})`);
    }
  }
  return { xml: out, report: done.report };
}

/** The same, on .als files' bytes (gzipped XML). */
export function unjoinAls(als: Buffer, at: number, old: Buffer, was: JoinCut, sectionsTrack?: string): { als: Buffer; report: SeparateReport } {
  const { xml, report } = unjoinXml(gunzipSync(als).toString('utf8'), at, gunzipSync(old).toString('utf8'), was, sectionsTrack);
  return { als: gzipSync(Buffer.from(xml, 'utf8')), report };
}

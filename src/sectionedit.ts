// Session Builder's section changes, by editing the saved Live set (.als): take a section out of a song
// (everything after it moves up to close the gap), add another copy of a section the song already has
// (everything after it moves down to make room), and put back a section taken out earlier.
//
// Each change is a new timeline made of pieces of the old one, laid end to end: taking out [a, b) is
// "up to a, then from b on"; adding a copy of [a, b) at p is "up to p, then a to b, then from p on".
// Everything in the set is carried by the piece it's in:
//   - arrangement clips on every track: a clip across a piece's edge is cut there, the way Live cuts a
//     clip (checked against a session Jeremy cut by hand in Live, "Worthy … One Time Use"): the piece
//     starts later in the clip's audio (its LoopStart moves on by as much; a looped clip's StartRelative
//     instead), and its LoopEnd is its LoopStart plus its length;
//   - locators: a section's locator goes with each copy; a song's locator and STOP markers are never
//     copied, and never lost (one in a piece taken out stays where the cut is);
//   - automation (tempo, time signature, any track's automation): each piece gets a point at its start
//     and end with the value it had there, so a section keeps its tempo wherever it goes;
//   - the playhead and loop start.
// Putting a section back takes the piece from the set as it was before it was taken out (kept in the
// Backup folder), so it comes back exactly as it was. Only numbers and copies of clips, locators and
// points change in the file. Before anything is written, the new set is read back and checked.

import { gunzipSync, gzipSync } from 'node:zlib';
import { fmt } from './alsedit.ts';
import { parse, type ClipPart, type EventPart, type Parsed } from './relayout.ts';
import { parseXml } from './xmltree.ts';
import { splitKey } from './keys.ts';

const readLocators = (xml: string) => parse(xml).locators;

const eps = 1e-6;
/** A song marker's name without its key, which changes when the song's key does. */
const title = (name: string) => splitKey(name).title;
const STOP = /^(stop|--)$/i;

/** A piece of a timeline: [from, to) of the set itself ('set'), or of an earlier version of it ('old'). */
export interface Piece {
  src: 'set' | 'old';
  from: number;
  to: number;
}

export type SectionEdit =
  | { do: 'remove'; from: number; to: number }
  | { do: 'repeat'; from: number; to: number; at: number } // another copy of [from, to), starting at `at`
  | { do: 'putBack'; from: number; to: number; at: number }; // [from, to) of the old set, back in at `at`

export interface SectionReport {
  edit: SectionEdit;
  length: number; // beats the rest of the set moved (+ later, - earlier)
  clipsCut: number; // clips cut in two (or more) at a piece's edge
  clipsAdded: number;
  clipsRemoved: number;
  locatorsAdded: string[];
  locatorsRemoved: string[];
  pointsAdded: number;
}

/** The pieces for an edit. */
export function piecesFor(edit: SectionEdit): Piece[] {
  if (!(edit.to > edit.from + eps)) throw new Error('that section has no length');
  if (edit.do === 'remove') return [{ src: 'set', from: -Infinity, to: edit.from }, { src: 'set', from: edit.to, to: Infinity }];
  const src = edit.do === 'repeat' ? 'set' : 'old';
  return [
    { src: 'set', from: -Infinity, to: edit.at },
    { src, from: edit.from, to: edit.to },
    { src: 'set', from: edit.at, to: Infinity },
  ];
}

// ---- clips --------------------------------------------------------------------------------------

/** The value of the first `<Tag Value="…" />` in a stretch of a clip's text. */
const tagValue = (text: string, tag: string) => {
  const m = new RegExp(`<${tag} Value="([^"]*)"`).exec(text);
  return m ? m[1] : null;
};
const setTag = (text: string, tag: string, v: string) => {
  const re = new RegExp(`(<${tag} Value=")[^"]*(")`);
  if (!re.test(text)) throw new Error(`a clip without ${tag}`);
  return text.replace(re, `$1${v}$2`);
};

/** A clip's own loop settings (inside its <Loop> … </Loop>). */
function loopOf(text: string) {
  const m = /<Loop>([\s\S]*?)<\/Loop>/.exec(text);
  if (!m) return null;
  const n = (t: string) => Number(tagValue(m[1], t));
  return { start: n('LoopStart'), end: n('LoopEnd'), rel: n('StartRelative'), on: tagValue(m[1], 'LoopOn') === 'true', at: m.index, text: m[0] };
}

/**
 * The text of a clip cut to [ps, pe) (arrangement beats) and placed at `at`, as Live writes a clip cut
 * in the arrangement. `id` is a new Id for a second piece.
 */
export function clipPiece(text: string, c: ClipPart, ps: number, pe: number, at: number, id: number | null): string {
  const cs = c.start?.value ?? c.time.value;
  const trim = ps - cs;
  // Untouched: not moved, not cut, the same Id. Its text stays exactly as it was.
  if (id === null && Math.abs(at - cs) < 1e-9 && Math.abs(trim) < 1e-9 && Math.abs(pe - (c.end?.value ?? pe)) < 1e-9) return text;
  let out = text;
  // The opening tag's Time and Id.
  const open = /^(\s*<(?:AudioClip|MidiClip)\b[^>]*>)/.exec(out);
  if (!open) throw new Error('a clip Ablecon can\'t read');
  let head = open[1].replace(/\bTime="[^"]*"/, `Time="${fmt(at)}"`);
  if (id !== null) head = head.replace(/\bId="[^"]*"/, `Id="${id}"`);
  out = head + out.slice(open[1].length);
  out = setTag(out, 'CurrentStart', fmt(at));
  out = setTag(out, 'CurrentEnd', fmt(at + (pe - ps)));
  if (Math.abs(trim) > eps || Math.abs(pe - (c.end?.value ?? pe)) > eps) {
    if (/<IsWarped Value="false"/.test(text) && /^\s*<AudioClip/.test(text)) {
      throw new Error(`a clip on "${c.trackName}" isn't warped, so Ablecon can't cut it at a section's edge`);
    }
    const loop = loopOf(out);
    if (!loop) throw new Error(`a clip on "${c.trackName}" without loop settings`);
    let body = loop.text;
    if (loop.on) {
      // A looped clip carries on round its loop: it starts that much further round.
      const len = loop.end - loop.start;
      // (Not round it yet while it's still in the run-up before the loop.)
      const on = loop.rel + trim;
      const rel = trim > eps && len > eps && on >= 0 ? on % len : on;
      body = setTag(body, 'StartRelative', fmt(rel));
    } else {
      // As Live does: the start marker moves on, and the end marker is the start plus the length.
      const start = loop.start + trim;
      body = setTag(body, 'LoopStart', fmt(start));
      body = setTag(body, 'LoopEnd', fmt(start + (pe - ps)));
    }
    out = out.slice(0, loop.at) + body + out.slice(loop.at + loop.text.length);
    // A fade belongs to the clip's own start and end, not to where it was cut.
    if (trim > eps) out = noFade(out, 'In');
    if (pe < (c.end?.value ?? pe) - eps) out = noFade(out, 'Out');
  }
  return out;
}

const noFade = (text: string, side: 'In' | 'Out') => text
  .replace(new RegExp(`(<Fade${side}Length Value=")[^"]*(")`), '$10$2')
  .replace(new RegExp(`(<IsDefaultFade${side} Value=")[^"]*(")`), '$1true$2');

/** An audio clip's Transpose (null for a MIDI clip). */
const pitchOf = (text: string) => {
  const v = tagValue(text, 'PitchCoarse');
  return v === null ? null : Number(v);
};

// ---- the edit -----------------------------------------------------------------------------------

interface Source {
  xml: string;
  parsed: Parsed;
}

/**
 * How far each track's clips of the song moved (Transpose) since the old set, so a section put back is
 * in the key the song has now. Tracks nobody transposed (click, guide) come out at 0.
 */
function movedSince(old: Source, cur: Source, pieces: Piece[], songLocator: (name: string) => boolean): (list: number) => number {
  const at = pieces.findIndex((p) => p.src === 'old');
  if (at < 1) return () => 0;
  const songs = (s: Source) => s.parsed.locators.filter((l) => songLocator(l.name)).sort((a, b) => a.time - b.time);
  const was = songs(old).filter((l) => l.time <= pieces[at].from + eps).at(-1);
  const now = was && songs(cur).filter((l) => title(l.name) === title(was.name) && l.time <= pieces[at - 1].to + eps).at(-1);
  if (!was || !now) return () => 0;
  const usual = (s: Source, song: { time: number }, list: number): number | null => {
    const start = song.time;
    const end = songs(s).find((l) => l.time > start + eps)?.time ?? Infinity;
    const count = new Map<number, number>();
    for (const c of s.parsed.clips) {
      const cs = c.start?.value ?? c.time.value;
      const pitch = c.list === list && cs >= start - eps && cs < end - eps ? pitchOf(s.xml.slice(c.from, c.to)) : null;
      if (pitch !== null) count.set(pitch, (count.get(pitch) ?? 0) + 1);
    }
    return [...count].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  };
  const shifts = cur.parsed.clipLists.map((_, i) => {
    const a = usual(old, was, i);
    const b = usual(cur, now, i);
    return a === null || b === null ? null : b - a;
  });
  const others = shifts.filter((x): x is number => !!x);
  // A track with nothing left in the song goes along with the rest, unless it's never transposed.
  const rest = others.sort((a, b) => others.filter((x) => x === b).length - others.filter((x) => x === a).length)[0] ?? 0;
  return (list) => shifts[list] ?? (/click|guide/i.test(cur.parsed.clipLists[list].trackName) ? 0 : rest);
}

/**
 * Lays the pieces end to end and writes the new set. `songLocator` says which locators are a song's
 * (by name); those and STOPs are never copied and never lost.
 */
export function rebuildXml(
  xml: string,
  pieces: Piece[],
  old: string | null,
  songLocator: (name: string) => boolean,
  stayAt: { name: string; time: number } | null = null, // a song's locator that stays put (a section added at its start)
) {
  const cur: Source = { xml, parsed: parse(xml) };
  const prev: Source | null = old === null ? null : { xml: old, parsed: parse(old) };
  if (pieces.some((p) => p.src === 'old')) {
    if (!prev) throw new Error('the set as it was isn\'t there');
    // The old set must have the same tracks, so its clips and automation go back on the same ones.
    const names = (p: Parsed) => p.clipLists.map((l) => l.trackName).join('\n');
    if (names(prev.parsed) !== names(cur.parsed) || prev.parsed.envelopes.length !== cur.parsed.envelopes.length) {
      throw new Error('the tracks have changed since that section was taken out, so it can\'t be put back');
    }
  }
  const srcOf = (p: Piece) => (p.src === 'set' ? cur : prev!);
  const moved = prev ? movedSince(prev, cur, pieces, songLocator) : () => 0;
  // Where each piece starts in the new timeline (the first one stays where it is).
  const starts: number[] = [];
  let at = pieces[0].to;
  pieces.forEach((p, i) => {
    if (i === 0) {
      starts.push(0); // offset 0: everything before the first cut stays
      return;
    }
    starts.push(at);
    at += p.to - p.from;
  });
  const place = (i: number, t: number) => (i === 0 ? t : starts[i] + (t - pieces[i].from));
  const pieceEnd = (i: number) => (i === 0 ? pieces[0].to : starts[i] + (pieces[i].to - pieces[i].from));
  const within = (p: Piece, t: number) => t >= p.from - eps && t < p.to - eps;
  // The first piece showing each moment of the set (later pieces showing it again are copies).
  const firstShows = (src: 'set' | 'old', t: number) => pieces.findIndex((p) => p.src === src && within(p, t));

  const report: Omit<SectionReport, 'edit' | 'length'> = { clipsCut: 0, clipsAdded: 0, clipsRemoved: 0, locatorsAdded: [], locatorsRemoved: [], pointsAdded: 0 };
  const edits: Array<{ from: number; to: number; text: string }> = [];

  // Clips: every piece of every clip, each track's list written in time order.
  let nextId = 1 + Math.max(0, ...[cur, prev].filter((s): s is Source => !!s).flatMap((s) =>
    s.parsed.clips.map((c) => Number(/\bId="(\d+)"/.exec(s.xml.slice(c.from, c.to))?.[1] ?? 0))));
  const lists = cur.parsed.clipLists.map(() => [] as Array<{ start: number; end: number; text: string }>);
  const usedOnce = new Set<ClipPart>();
  const covered = new Set<ClipPart>();
  pieces.forEach((p, i) => {
    const s = srcOf(p);
    for (const c of s.parsed.clips) {
      const cs = c.start?.value ?? c.time.value;
      const ce = c.end?.value ?? cs;
      const ps = Math.max(cs, p.from);
      const pe = Math.min(ce, p.to);
      if (pe - ps < 1e-4) continue;
      const text = s.xml.slice(c.from, c.to);
      const first = s === cur && !usedOnce.has(c);
      let piece = clipPiece(text, c, ps, pe, place(i, ps), first ? null : nextId++);
      const shift = s === prev ? moved(c.list) : 0;
      if (shift && pitchOf(piece) !== null) piece = setTag(piece, 'PitchCoarse', String(pitchOf(piece)! + shift));
      if (s === cur) {
        if (usedOnce.has(c)) report.clipsAdded++;
        else if (ps > cs + eps || pe < ce - eps) report.clipsCut++;
        usedOnce.add(c);
        covered.add(c);
      } else report.clipsAdded++;
      lists[c.list].push({ start: place(i, ps), end: place(i, ps) + (pe - ps), text: piece });
    }
  });
  report.clipsRemoved = cur.parsed.clips.filter((c) => !covered.has(c)).length;
  cur.parsed.clipLists.forEach((l, i) => {
    const mine = cur.parsed.clips.filter((c) => c.list === i);
    const sorted = [...lists[i]].sort((a, b) => a.start - b.start);
    for (let k = 1; k < sorted.length; k++) {
      if (sorted[k].start < sorted[k - 1].end - 1e-3) {
        throw new Error(`that would put two clips on top of each other on "${l.trackName}" (at beat ${Math.round(sorted[k].start * 100) / 100})`);
      }
    }
    const text = sorted.map((x) => x.text).join('');
    if (mine.length) edits.push({ from: mine[0].from, to: mine[mine.length - 1].to, text });
    else if (text) edits.push({ from: l.from, to: l.from, text });
  });

  // Locators.
  if (cur.parsed.locatorList) {
    const out: Array<{ time: number; text: string }> = [];
    const idOf = (text: string) => Number(/<Locator\b[^>]*\bId="(\d+)"/.exec(text)?.[1] ?? 0);
    let locatorId = 1 + Math.max(0, ...cur.parsed.locators.map((l) => idOf(xml.slice(l.from, l.to))));
    pieces.forEach((p, i) => {
      const s = srcOf(p);
      for (const loc of s.parsed.locators) {
        if (!within(p, loc.time)) continue;
        if (s === cur && stayAt && loc.name === stayAt.name && Math.abs(loc.time - stayAt.time) < eps) continue;
        const song = songLocator(loc.name) || STOP.test(loc.name.trim());
        const first = s === cur && firstShows('set', loc.time) === i;
        if (!first && song) continue; // a song's own locator and STOPs are never copied
        const t = place(i, loc.time);
        let text = s.xml.slice(loc.from, loc.to);
        if (!first) text = text.replace(/(<Locator\b[^>]*\bId=")\d+(")/, `$1${locatorId++}$2`); // a copy has an Id of its own
        out.push({ time: t, text: Math.abs(t - loc.time) < 1e-9 ? text : text.replace(/<Time Value="[^"]*" \/>/, `<Time Value="${fmt(t)}" />`) });
        if (!first) report.locatorsAdded.push(loc.name);
      }
    });
    for (const loc of cur.parsed.locators) {
      if (stayAt && loc.name === stayAt.name && Math.abs(loc.time - stayAt.time) < eps) {
        out.push({ time: loc.time, text: cur.xml.slice(loc.from, loc.to) });
        continue;
      }
      if (firstShows('set', loc.time) >= 0) continue;
      if (songLocator(loc.name) || STOP.test(loc.name.trim())) {
        // In a piece taken out: it stays, where the cut is (the next piece of the set after it).
        const k = pieces.findIndex((p) => p.src === 'set' && p.from >= loc.time - eps);
        if (k >= 0) {
          out.push({ time: starts[k], text: cur.xml.slice(loc.from, loc.to).replace(/<Time Value="[^"]*" \/>/, `<Time Value="${fmt(starts[k])}" />`) });
          continue;
        }
      }
      report.locatorsRemoved.push(loc.name);
    }
    out.sort((a, b) => a.time - b.time);
    edits.push({ from: cur.parsed.locatorList.from, to: cur.parsed.locatorList.to, text: out.map((o) => o.text).join('') });
  }

  // Automation: in each piece its own points, and its value at its start and end.
  cur.parsed.envelopes.forEach((env, e) => {
    if (!env.events.length) return;
    const envs = { set: env, old: prev?.parsed.envelopes[e] };
    const changes = (x: typeof env | undefined) => !!x && new Set(x.events.map((v) => v.value)).size > 1;
    if (!changes(envs.set) && !(pieces.some((p) => p.src === 'old') && changes(envs.old))) return;
    const sorted = (x: typeof env) => [...x.events].sort((a, b) => a.time - b.time || a.seq - b.seq);
    const evs = { set: sorted(env), old: envs.old ? sorted(envs.old) : [] };
    const stepped = env.events[0].kind !== 'FloatEvent';
    const valueAt = (ev: EventPart[], t: number, side: 'before' | 'after'): number | null => {
      const here = ev.filter((v) => Math.abs(v.time - t) < eps);
      if (here.length) return side === 'before' ? here[0].value : here[here.length - 1].value;
      const before = [...ev].reverse().find((v) => v.time < t);
      const next = ev.find((v) => v.time > t);
      if (!before) return next ? next.value : null;
      if (!next || stepped) return before.value;
      return before.value + ((next.value - before.value) * (t - before.time)) / (next.time - before.time);
    };
    let id = Math.max(...[...evs.set, ...evs.old].map((v) => v.id)) + 1;
    const kind = env.events[0].kind;
    const point = (t: number, v: number) =>
      `<${kind} Id="${id++}" Time="${fmt(t)}" Value="${kind === 'BoolEvent' ? (v ? 'true' : 'false') : fmt(v)}" />`;
    const out: Array<{ time: number; order: number; text: string }> = [];
    let order = 0;
    pieces.forEach((p, i) => {
      const ev = evs[p.src];
      const own = ev.filter((v) => v.time >= p.from - eps && v.time < p.to - eps);
      if (Number.isFinite(p.from) && !own.some((v) => Math.abs(v.time - p.from) < eps)) {
        const v = valueAt(ev, p.from, 'after');
        if (v !== null) {
          out.push({ time: place(i, p.from), order: order++, text: point(place(i, p.from), v) });
          report.pointsAdded++;
        }
      }
      for (const v of own) {
        const t = place(i, v.time);
        if (p.src === 'set' && firstShows('set', v.time) === i) {
          out.push({ time: t, order: order++, text: Math.abs(t - v.time) < eps ? v.text : v.text.replace(/Time="[^"]*"/, `Time="${fmt(t)}"`) });
        } else {
          out.push({ time: t, order: order++, text: point(t, v.value) }); // a copy: a point of its own
          report.pointsAdded++;
        }
      }
      if (Number.isFinite(p.to)) {
        const v = valueAt(ev, p.to, 'before');
        if (v !== null) {
          out.push({ time: pieceEnd(i), order: order++, text: point(pieceEnd(i), v) });
          report.pointsAdded++;
        }
      }
    });
    out.sort((a, b) => a.time - b.time || a.order - b.order);
    edits.push({ from: env.inner.from, to: env.inner.to, text: out.map((o) => `\n${env.indent}${o.text}`).join('') + `\n${env.closeIndent}` });
  });

  // The playhead and loop start: where that moment is now (the cut, if it was taken out).
  for (const v of cur.parsed.transport) {
    let k = firstShows('set', v.value);
    let t: number;
    if (k >= 0) t = place(k, v.value);
    else {
      k = pieces.findIndex((p) => p.src === 'set' && p.from >= v.value - eps);
      t = k >= 0 ? starts[k] : v.value;
    }
    edits.push({ from: v.from, to: v.to, text: fmt(t) });
  }

  edits.sort((a, b) => b.from - a.from || b.to - a.to);
  let text = xml;
  for (const ed of edits) text = text.slice(0, ed.from) + ed.text + text.slice(ed.to);
  return { xml: text, report };
}

/** A section edit on the set's text, checked before it's handed back. */
export function sectionXml(xml: string, edit: SectionEdit, songNames: string[], old: string | null = null) {
  const pieces = piecesFor(edit);
  const titles = new Set(songNames.map(title));
  const isSong = (name: string) => titles.has(title(name));
  // A section added at its own song's start goes after the song's locator, not before it.
  let stayAt: { name: string; time: number } | null = null;
  if (edit.do !== 'remove') {
    const from = readLocators(edit.do === 'repeat' ? xml : old ?? xml).filter((l) => isSong(l.name) && l.time <= edit.from + eps).at(-1);
    const here = from && readLocators(xml).find((l) => title(l.name) === title(from.name) && Math.abs(l.time - edit.at) < eps);
    if (here) stayAt = { name: here.name, time: here.time };
  }
  const { xml: out, report } = rebuildXml(xml, pieces, old, isSong, stayAt);
  const length = edit.do === 'remove' ? -(edit.to - edit.from) : edit.to - edit.from;
  checkResult(xml, out, edit, length, songNames, stayAt?.name ?? null);
  return { xml: out, report: { edit, length, ...report } as SectionReport };
}

/**
 * Reads the new set back and checks it before anything is written: it reads as XML, every track keeps
 * its clips' sound files, every song's locator is still there (moved by the change only if it's after
 * it), and nothing after the change has gone missing.
 */
export function checkResult(before: string, after: string, edit: SectionEdit, length: number, songNames: string[], stays: string | null = null) {
  try {
    parseXml(after);
  } catch (e) {
    throw new Error(`the changed set didn't read back (${(e as Error).message}): nothing was changed`);
  }
  const a = parse(before);
  const b = parse(after);
  const fail = (why: string) => { throw new Error(`Ablecon's check of the changed set failed (${why}): nothing was changed`); };
  if (a.clipLists.length !== b.clipLists.length) fail('the tracks changed');
  const files = (p: Parsed, xml: string) => a.clipLists.map((_, i) => new Set(p.clips.filter((c) => c.list === i)
    .map((c) => /<RelativePath Value="([^"]*)"/.exec(xml.slice(c.from, c.to))?.[1] ?? '')));
  const fa = files(a, before);
  const fb = files(b, after);
  const cutFrom = edit.do === 'remove' ? edit.from : edit.at;
  fa.forEach((set, i) => {
    for (const f of set) {
      // A sound used only inside a section taken out may go; any other must still be there.
      const onlyInside = edit.do === 'remove' && a.clips.filter((c) => c.list === i && (/<RelativePath Value="([^"]*)"/.exec(before.slice(c.from, c.to))?.[1] ?? '') === f)
        .every((c) => (c.start?.value ?? c.time.value) >= edit.from - eps && (c.end?.value ?? 0) <= edit.to + eps);
      if (!fb[i].has(f) && !onlyInside) fail(`a sound file left "${a.clipLists[i].trackName}"`);
    }
  });
  for (const name of new Set(songNames)) {
    const was = a.locators.filter((l) => l.name === name).map((l) => l.time);
    const now = b.locators.filter((l) => l.name === name).map((l) => l.time);
    if (!was.length) fail(`Ablecon couldn't find the song's locator "${name}" in the saved set`);
    if (was.length !== now.length) fail(`the locator "${name}" went missing or was copied`);
    was.forEach((t, k) => {
      const want = name === stays && Math.abs(t - cutFrom) < eps ? t
        : t >= cutFrom + (edit.do === 'remove' ? edit.to - edit.from : 0) - eps ? t + length
        : edit.do === 'remove' && t >= edit.from - eps ? edit.from : t;
      if (Math.abs(now[k] - want) > 1e-3) fail(`"${name}" would be at beat ${fmt(now[k])}, not ${fmt(want)}`);
    });
  }
}

/** The same, on a .als file's bytes (gzipped XML). */
export function sectionAls(als: Buffer, edit: SectionEdit, songNames: string[], old: Buffer | null = null) {
  const { xml, report } = sectionXml(gunzipSync(als).toString('utf8'), edit, songNames, old ? gunzipSync(old).toString('utf8') : null);
  return { als: gzipSync(Buffer.from(xml, 'utf8')), report };
}

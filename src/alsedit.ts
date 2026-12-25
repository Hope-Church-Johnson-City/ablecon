// Separating two songs that run into each other, by editing the saved Live set (.als: gzipped XML).
//
// Live doesn't let a Remote Script move arrangement automation (the tempo lane included) or insert
// time, so this works on the saved file instead, like Live's own Edit → Insert Silence across every
// track: everything from the second song on moves later by the same amount. That covers every
// arrangement clip on every track (stems, click, guide, Sections), the locators, and every automation
// point (tempo, time signature, any track's automation). A STOP locator is added after the first song's
// stems end. Times are in beats. The text of the file is left exactly as it was apart from the numbers
// that change and the new locator.

import { gunzipSync, gzipSync } from 'node:zlib';

export interface SeparateOptions {
  at: number; // where the second song starts (its locator), in beats
  gapBeats?: number; // at least this much silence between the STOP and the second song (default 8)
  barBeats?: number; // the shift is whole bars of this many beats, so bar lines stay where they were (default 4)
  stopName?: string; // default "STOP"
  stopAt?: number; // exactly here, instead of after the first song's longest stem
  shift?: number; // exactly this far, instead of whole bars after the gap
}

export interface SeparateReport {
  at: number;
  shift: number; // beats everything from `at` on moved by
  stopAt: number; // where the STOP locator went
  clips: number; // arrangement clips moved
  locators: number; // locators moved
  automationPoints: number; // automation points moved
  heldPoints: number; // points added so a ramp across `at` keeps its value over the gap
  tails: Array<{ track: string; end: number }>; // clips of the first song that run past `at`
}

interface Edit {
  from: number;
  to: number;
  text: string;
}

export const fmt = (n: number) => String(Math.round(n * 1e9) / 1e9);

/** The time a number in the file stands for, and where its digits are. */
export interface Num {
  value: number;
  from: number;
  to: number;
}

export interface Tag {
  name: string;
  attrs: string;
  start: number; // index of "<"
  end: number; // index after ">"
  selfClosing: boolean;
  closing: boolean;
}

export function* tags(xml: string): Generator<Tag> {
  const re = /<(\/?)([A-Za-z_][\w.-]*)([^>]*?)(\/?)>/g;
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    if (xml[m.index + 1] === '?' || xml[m.index + 1] === '!') continue;
    yield { name: m[2], attrs: m[3], start: m.index, end: m.index + m[0].length, selfClosing: m[4] === '/', closing: m[1] === '/' };
  }
}

/** An attribute's number and where it is in the file. */
export function attrNum(xml: string, tag: Tag, attr: string): Num | null {
  const re = new RegExp(`\\s${attr}="(-?[0-9.eE+-]+)"`);
  const m = re.exec(tag.attrs);
  if (!m) return null;
  const from = tag.start + 1 + tag.name.length + m.index + m[0].indexOf('"') + 1;
  return { value: Number(m[1]), from, to: from + m[1].length };
}

/**
 * Moves everything at or after `at` later, so the song starting there is separated from the one
 * before it with a STOP in between. Returns the new file text and what was done.
 */
export function separateXml(xml: string, opts: SeparateOptions): { xml: string; report: SeparateReport } {
  const at = opts.at;
  const eps = 1e-6;
  const stack: Tag[] = [];
  const inside = (name: string) => stack.some((t) => t.name === name);
  const parentIs = (...names: string[]) => names.every((n, i) => stack[stack.length - names.length + i]?.name === n);

  // ---- first pass: find what moves ----------------------------------------------------------
  const clipTimes: Num[] = []; // clip Time attributes and CurrentStart/CurrentEnd values to move
  let clips = 0;
  const tails: SeparateReport['tails'] = [];
  const locatorTimes: Num[] = [];
  const locators: Array<{ id: number; time: number; blockStart: number; blockEnd: number; name: string }> = [];
  let locatorsClose = -1; // where the inner </Locators> is
  const envelopes: Array<{ events: Array<{ tag: Tag; time: Num; value: Num | null; id: number }>; eventsClose: number }> = [];
  const transport: Num[] = [];

  let clip: { tag: Tag; time: Num; start: Num | null; end: Num | null; trackName: string } | null = null;
  let trackName = '';
  let locator: { id: number; time: number; start: number; name: string } | null = null;
  let envelope: (typeof envelopes)[number] | null = null;

  for (const tag of tags(xml)) {
    if (tag.closing) {
      const open = stack.pop();
      if (!open) continue;
      if (clip && open === clip.tag) {
        const startsAfter = clip.time.value >= at - 1e-3; // (a clip can start a hair before its song)
        if (startsAfter) {
          clipTimes.push(clip.time);
          if (clip.start) clipTimes.push(clip.start);
          if (clip.end) clipTimes.push(clip.end);
          clips++;
        } else if (clip.end && clip.end.value > at + eps) {
          tails.push({ track: clip.trackName, end: clip.end.value });
        }
        clip = null;
      }
      if (locator && open.name === 'Locator') {
        locators.push({ ...locator, blockStart: locator.start, blockEnd: tag.end });
        locator = null;
      }
      if (open.name === 'Locators' && parentIs('LiveSet', 'Locators')) locatorsClose = tag.start;
      if (envelope && open.name === 'Events') {
        envelope.eventsClose = tag.start;
        envelopes.push(envelope);
        envelope = null;
      }
      continue;
    }

    // Arrangement clips (and clips in take lanes): not Session clips in clip slots, not grooves.
    if ((tag.name === 'AudioClip' || tag.name === 'MidiClip') && !clip && !inside('ClipSlot') && !inside('GroovePool')
      && (parentIs('ArrangerAutomation', 'Events') || parentIs('ClipAutomation', 'Events'))) {
      const time = attrNum(xml, tag, 'Time');
      if (time) clip = { tag, time, start: null, end: null, trackName };
    } else if (clip && (tag.name === 'CurrentStart' || tag.name === 'CurrentEnd') && stack[stack.length - 1] === clip.tag) {
      const v = attrNum(xml, tag, 'Value');
      if (tag.name === 'CurrentStart') clip.start = v;
      else clip.end = v;
    }

    // The track's name, for the report.
    if (tag.name === 'EffectiveName' && parentIs('Name') && stack.length >= 2 && /Track$/.test(stack[stack.length - 2].name)) {
      trackName = /Value="([^"]*)"/.exec(tag.attrs)?.[1] ?? trackName;
    }

    // Locators.
    if (tag.name === 'Locator' && parentIs('LiveSet', 'Locators', 'Locators')) {
      locator = { id: Number(/Id="(\d+)"/.exec(tag.attrs)?.[1] ?? 0), time: NaN, start: tag.start, name: '' };
    } else if (locator && tag.name === 'Time' && parentIs('Locator')) {
      const v = attrNum(xml, tag, 'Value');
      if (v) {
        locator.time = v.value;
        if (v.value >= at - eps) locatorTimes.push(v);
      }
    } else if (locator && tag.name === 'Name' && parentIs('Locator')) {
      locator.name = /Value="([^"]*)"/.exec(tag.attrs)?.[1] ?? '';
    }

    // Arrangement automation: track-level envelopes (the main track's tempo among them), not clip envelopes.
    if (tag.name === 'Events' && parentIs('AutomationEnvelope', 'Automation') && inside('AutomationEnvelopes') && !inside('AudioClip') && !inside('MidiClip')) {
      envelope = { events: [], eventsClose: -1 };
    } else if (envelope && /Event$/.test(tag.name) && parentIs('Events')) {
      const time = attrNum(xml, tag, 'Time');
      if (time) envelope.events.push({ tag, time, value: attrNum(xml, tag, 'Value'), id: Number(/Id="(\d+)"/.exec(tag.attrs)?.[1] ?? 0) });
    }

    // The transport's loop and playhead.
    if ((tag.name === 'LoopStart' || tag.name === 'CurrentTime') && parentIs('LiveSet', 'Transport')) {
      const v = attrNum(xml, tag, 'Value');
      if (v && v.value >= at - eps) transport.push(v);
    }

    if (!tag.selfClosing) stack.push(tag);
  }

  if (locatorsClose < 0) throw new Error('this set has no locator list');
  const songLocator = locators.find((l) => Math.abs(l.time - at) < eps);
  if (!songLocator) throw new Error(`no locator at beat ${fmt(at)}`);
  // Already separated: the locator just before the song is a STOP (or "--", the other stop marker).
  const before = locators.filter((l) => l.time < at - eps).sort((a, b) => b.time - a.time)[0];
  if (before && /^(stop|--)$/i.test(before.name.trim())) {
    throw new Error(`"${songLocator.name}" already has a STOP before it`);
  }

  // ---- how far ----------------------------------------------------------------------------
  // After the first song's longest stem (stems end a hair past the beat: round to it).
  const end = Math.max(at, ...tails.map((t) => t.end));
  const stopAt = opts.stopAt ?? (Math.abs(end - Math.round(end * 4) / 4) < 1e-3 ? Math.round(end * 4) / 4 : end);
  const bar = opts.barBeats ?? 4;
  const shift = opts.shift ?? Math.ceil((stopAt - at + (opts.gapBeats ?? 8)) / bar - eps) * bar;

  // ---- second pass: the edits ---------------------------------------------------------------
  const edits: Edit[] = [];
  const move = (n: Num) => edits.push({ from: n.from, to: n.to, text: fmt(n.value + shift) });
  clipTimes.forEach(move);
  locatorTimes.forEach(move);
  transport.forEach(move);

  let automationPoints = 0;
  let heldPoints = 0;
  for (const env of envelopes) {
    const before = env.events.filter((e) => e.time.value < at - eps);
    const after = env.events.filter((e) => e.time.value >= at - eps);
    for (const e of after) move(e.time);
    automationPoints += after.length;
    // A ramp from before `at` to after it: hold its value at `at` over the gap, as Insert Silence does.
    const last = before.at(-1);
    const next = after[0];
    if (last && next && Math.abs(next.time.value - at) > eps && last.value && next.value && last.tag.name === 'FloatEvent'
      && last.value.value !== next.value.value) {
      const k = (at - last.time.value) / (next.time.value - last.time.value);
      const v = last.value.value + (next.value.value - last.value.value) * k;
      let id = Math.max(...env.events.map((e) => e.id)) + 1;
      const indent = xml.slice(xml.lastIndexOf('\n', next.tag.start) + 1, next.tag.start);
      const point = (time: number) => `<FloatEvent Id="${id++}" Time="${fmt(time)}" Value="${fmt(v)}" />\n${indent}`;
      edits.push({ from: next.tag.start, to: next.tag.start, text: point(at) + point(at + shift) });
      heldPoints += 2;
    }
  }

  // The STOP locator: a copy of the song's own locator block, renamed, with a new id and time,
  // placed just before it so the list stays in time order.
  const block = xml.slice(songLocator.blockStart, songLocator.blockEnd);
  const newId = Math.max(...locators.map((l) => l.id)) + 1;
  const stopBlock = block
    .replace(/^<Locator Id="\d+">/, `<Locator Id="${newId}">`)
    .replace(/<Time Value="[^"]*" \/>/, `<Time Value="${fmt(stopAt)}" />`)
    .replace(/<Name Value="[^"]*" \/>/, `<Name Value="${opts.stopName ?? 'STOP'}" />`)
    .replace(/<IsSongStart Value="true" \/>/, '<IsSongStart Value="false" />');
  const indent = xml.slice(xml.lastIndexOf('\n', songLocator.blockStart) + 1, songLocator.blockStart);
  edits.push({ from: songLocator.blockStart, to: songLocator.blockStart, text: `${stopBlock}\n${indent}` });

  // Apply from the end so earlier positions stay right.
  edits.sort((a, b) => b.from - a.from || b.to - a.to);
  let out = xml;
  for (const e of edits) out = out.slice(0, e.from) + e.text + out.slice(e.to);

  return {
    xml: out,
    report: { at, shift, stopAt, clips, locators: locatorTimes.length, automationPoints, heldPoints, tails },
  };
}

// ---- what the saved set's arrangement holds (to check it's the set open in Live) ---------------

export interface SavedArrangement {
  locators: Array<{ time: number; name: string }>; // in time order
  clips: Array<{ start: number; end: number; pitch: number | null; track: string }>; // arrangement clips
}

/** The locators and arrangement clips of a saved set (the parts Live also reports to Ablecon). */
export function readArrangement(xml: string): SavedArrangement {
  const stack: Tag[] = [];
  const inside = (name: string) => stack.some((t) => t.name === name);
  const parentIs = (...names: string[]) => names.every((n, i) => stack[stack.length - names.length + i]?.name === n);
  const out: SavedArrangement = { locators: [], clips: [] };
  let trackName = '';
  let clip: { tag: Tag; start: number; end: number; pitch: number | null } | null = null;
  let locator: { time: number; name: string } | null = null;
  for (const tag of tags(xml)) {
    if (tag.closing) {
      const open = stack.pop();
      if (clip && open === clip.tag) {
        out.clips.push({ start: clip.start, end: clip.end, pitch: clip.pitch, track: trackName });
        clip = null;
      }
      if (locator && open?.name === 'Locator') {
        out.locators.push(locator);
        locator = null;
      }
      continue;
    }
    if ((tag.name === 'AudioClip' || tag.name === 'MidiClip') && !clip && !inside('ClipSlot') && !inside('GroovePool')
      && (parentIs('ArrangerAutomation', 'Events') || parentIs('ClipAutomation', 'Events'))) {
      clip = { tag, start: NaN, end: NaN, pitch: null };
    } else if (clip && stack[stack.length - 1] === clip.tag && (tag.name === 'CurrentStart' || tag.name === 'CurrentEnd')) {
      const v = attrNum(xml, tag, 'Value')?.value ?? NaN;
      if (tag.name === 'CurrentStart') clip.start = v;
      else clip.end = v;
    } else if (clip && tag.name === 'PitchCoarse' && clip.tag.name === 'AudioClip' && !inside('Envelopes')) {
      clip.pitch = attrNum(xml, tag, 'Value')?.value ?? null;
    }
    if (tag.name === 'EffectiveName' && parentIs('Name') && stack.length >= 2 && /Track$/.test(stack[stack.length - 2].name)) {
      trackName = /Value="([^"]*)"/.exec(tag.attrs)?.[1] ?? trackName;
    }
    if (tag.name === 'Locator' && parentIs('LiveSet', 'Locators', 'Locators')) locator = { time: NaN, name: '' };
    else if (locator && parentIs('Locator') && tag.name === 'Time') locator.time = attrNum(xml, tag, 'Value')?.value ?? NaN;
    else if (locator && parentIs('Locator') && tag.name === 'Name') locator.name = /Value="([^"]*)"/.exec(tag.attrs)?.[1] ?? '';
    if (!tag.selfClosing) stack.push(tag);
  }
  out.locators.sort((a, b) => a.time - b.time);
  return out;
}

/** The same, on a .als file's bytes (gzipped XML). */
export function separateAls(als: Buffer, opts: SeparateOptions): { als: Buffer; report: SeparateReport } {
  const { xml, report } = separateXml(gunzipSync(als).toString('utf8'), opts);
  return { als: gzipSync(Buffer.from(xml, 'utf8')), report };
}

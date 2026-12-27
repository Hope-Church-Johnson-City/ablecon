// Session Builder's Swap (src/swapsong.ts): a song of a built Sunday changed for another prepped song.
// On a made-up MultiTracks drive: a Sunday built by Build Sundays, a song swapped, must come out as if
// Build Sundays had built it with the new song in that place (the same sound on every track at every
// beat, the same tempo, the same locators); and swapping back gives the set as it was.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { buildSunday, type SetList, type SetSong } from '../src/sundaybuild.ts';
import { checkSwap, insertXml, swapXml, type SwapPlan } from '../src/swapsong.ts';
import { prepSong } from '../src/prepsongs.ts';
import { el, find, findAll, iter, parseXml, serializeXml, setValue, value, type XmlElement } from '../src/xmltree.ts';
import { changeXml, type SongSpan } from '../src/relayout.ts';
import { drive, finishedSunday, referenceSet, sendCounts, songs, withReturns } from './multitracks-fixtures.ts';

async function prepped() {
  const d = await drive(songs);
  const sessions: Record<string, string> = {};
  for (const name of ['Slow-Album-G-72.00bpm', 'Fast-Album-A-128.00bpm', 'Changes-Album-Bb-70.00bpm', 'Waltz-Album-D-70.00bpm']) {
    const file = `${name.split('-')[0]}.als`;
    await prepSong(d.config, d.dirs[name], file);
    sessions[name.split('-')[0]] = path.join(d.dirs[name], file);
  }
  const sessionsDir = path.join(d.root, 'Sessions & Temps');
  await mkdir(sessionsDir, { recursive: true });
  const template = path.join(sessionsDir, 'Hope Multitracks Temp.als');
  await writeFile(template, gzipSync(referenceSet(d.refDir, path.join(d.root, 'Click and Guide Samples'))));
  const groupRef = await finishedSunday(d.root);
  return { ...d, sessions, template, groupRef };
}

type D = Awaited<ReturnType<typeof prepped>>;
const song = (d: D, title: string, after: 'stop' | 'flow'): SetSong => ({ title, key: 'C', after, session: d.sessions[title] });
const build = (d: D, list: SetSong[], dir: string) => buildSunday({ name: 'Sunday 12 06 26', template: d.template, group_reference: d.groupRef, songs: list } as SetList, { out: dir });

/** The songs as Ablecon reads them from the locators ("Title (Key)", STOP). */
function spans(xml: string): SongSpan[] {
  const locs = findAll(parseXml(xml), 'LiveSet/Locators/Locators/Locator').map((l) => ({ t: Number(value(l, 'Time')), n: value(l, 'Name') })).sort((a, b) => a.t - b.t);
  const starts = locs.filter((l) => /\(.*\)$/.test(l.n));
  return starts.map((s, i) => {
    const next = starts[i + 1]?.t ?? Infinity;
    const stop = locs.find((l) => l.n === 'STOP' && l.t > s.t && l.t <= next);
    return { name: s.n.replace(/\s*\([^)]*\)$/, ''), start: s.t, end: stop ? stop.t : next, stopAtEnd: !!stop };
  });
}

/**
 * What the set plays: each track's (by name) sound file and place in it at a beat, the tempo, the
 * locators. `files` turns a project's MultiTracks name back into the song's own stem.
 */
function heard(xml: string, files: Map<string, string>) {
  const root = parseXml(xml);
  const tracks = find(root, 'LiveSet/Tracks')!.children.map((t) => ({
    name: value(t, 'Name/EffectiveName'),
    clips: [...iter(t, 'ArrangerAutomation')].flatMap((a) => find(a, 'Events')!.children).filter((c) => c.tag.endsWith('Clip')).map((c: XmlElement) => {
      const rel = find(c, 'SampleRef/FileRef/RelativePath') ? value(c, 'SampleRef/FileRef/RelativePath') : value(c, 'Name');
      return { a: Number(value(c, 'CurrentStart')), e: Number(value(c, 'CurrentEnd')), ls: opt(c, 'Loop/LoopStart'), sr: opt(c, 'Loop/StartRelative'), file: files.get(rel) ?? rel };
    }),
  }));
  const at = (b: number) => tracks.map((t) => {
    const c = t.clips.find((x) => b >= x.a - 1e-9 && b < x.e - 1e-9);
    return c ? `${t.name}:${c.file}@${Math.round((c.ls + c.sr + b - c.a) * 1e6) / 1e6}` : '';
  }).filter(Boolean).sort().join(' | ');
  const mx = find(root, 'LiveSet/MainTrack/DeviceChain/Mixer')!;
  const tid = find(mx, 'Tempo/AutomationTarget')!.attrs.find(([k]) => k === 'Id')![1];
  const env = [...iter(find(root, 'LiveSet/MainTrack')!, 'AutomationEnvelope')].find((e) => value(e, 'EnvelopeTarget/PointeeId') === tid)!;
  const ev = find(env, 'Automation/Events')!.children.map((x) => [Number(x.attrs.find(([k]) => k === 'Time')![1]), Number(x.attrs.find(([k]) => k === 'Value')![1])]);
  const tempo = (b: number) => ev.filter(([t]) => t <= b + 1e-9).at(-1)![1];
  const locs = findAll(root, "LiveSet/Locators/Locators/Locator").map((l) => `${Math.round(Number(value(l, "Time")) * 1e6) / 1e6} ${value(l, "Name")}`).sort();
  const groups = find(root, 'LiveSet/Tracks')!.children.filter((t) => t.tag === 'GroupTrack').map((g) => value(g, 'Name/EffectiveName'));
  return { at, tempo, locs, groups };
}

const opt = (c: XmlElement, p: string) => (find(c, p) ? Number(value(c, p)) : 0);
const filesOf = (copies: Array<[string, string]>) => new Map(copies.map(([src, dst]) => [`MultiTracks/${dst}`, src]));
/** The stems that are (or will be) in the project: the made-up drive doesn't copy them. */
const inProject = (project: string, ...lists: Array<Array<[string, string]>>) => new Set(lists.flat().map(([, n]) => path.join(project, 'MultiTracks', n)));

function sameAs(a: ReturnType<typeof heard>, b: ReturnType<typeof heard>, end: number, what: string) {
  assert.deepEqual(b.locs, a.locs, `${what}: locators`);
  assert.deepEqual(b.groups, a.groups, `${what}: the song groups, in order`);
  for (let t = 0.125; t < end; t += 0.5) {
    assert.equal(b.at(t), a.at(t), `${what}: what plays at beat ${t}`);
    assert.equal(b.tempo(t), a.tempo(t), `${what}: tempo at beat ${t}`);
  }
}

test('a swapped song comes out as Build Sundays would have built it there: in the middle, running into the next, and last', async () => {
  const d = await prepped();
  const project = path.join(d.root, 'Sessions & Temps', 'Sunday 12 06 26 Project');
  const original = [song(d, 'Slow', 'flow'), song(d, 'Fast', 'stop'), song(d, 'Changes', 'stop')];
  const built = await build(d, original, project);
  const songsNow = spans(built.xml);
  assert.deepEqual(songsNow.map((s) => `${s.name}${s.stopAtEnd ? ' STOP' : ''}`), ['Slow', 'Fast STOP', 'Changes STOP']);
  for (const [k, after] of [[0, 'flow'], [1, 'stop'], [2, 'stop']] as const) {
    const plan: SwapPlan = await swapXml(built.xml, songsNow, k, { from: 'session', session: d.sessions.Waltz, title: 'Waltz' }, { project, taken: new Map(built.copies) });
    checkSwap(built.xml, plan, songsNow, k, project, inProject(project, built.copies, plan.copies));
    const want = original.map((s, j) => (j === k ? song(d, 'Waltz', after) : s));
    const direct = await build(d, want, path.join(d.root, `direct-${k}`));
    const end = 4 + Math.max(...direct.songs.map((s) => s.end));
    sameAs(heard(direct.xml, filesOf(direct.copies)), heard(plan.xml, filesOf([...built.copies, ...plan.copies])), end, `${original[k].title} swapped for Waltz`);
    assert.equal(plan.oldTitle, original[k].title);
    assert.equal(plan.newTitle, 'Waltz');
    assert.ok(plan.copies.every(([src]) => src.startsWith(path.dirname(d.sessions.Waltz))), 'only the new song\'s stems to copy');
    assert.ok(plan.copies.every(([, n]) => !built.copies.some(([, m]) => m === n)), 'never over a stem already in the project');
  }
});

test('swapping back gives the set as it was', async () => {
  const d = await prepped();
  const project = path.join(d.root, 'Sessions & Temps', 'Sunday 12 06 26 Project');
  const built = await build(d, [song(d, 'Slow', 'flow'), song(d, 'Fast', 'stop'), song(d, 'Changes', 'stop')], project);
  const before = spans(built.xml);
  for (const k of [0, 1, 2]) {
    const plan = await swapXml(built.xml, before, k, { from: 'session', session: d.sessions.Waltz, title: 'Waltz' }, { project, taken: new Map(built.copies) });
    const now = spans(plan.xml);
    assert.equal(now[k].name, 'Waltz');
    const back = await swapXml(plan.xml, now, k, { from: 'backup', xml: built.xml, songs: before, index: k, title: before[k].name }, { project });
    checkSwap(plan.xml, back, now, k, project, inProject(project, built.copies, plan.copies));
    const files = filesOf([...built.copies, ...plan.copies]);
    sameAs(heard(built.xml, files), heard(back.xml, files), 4 + Math.max(...built.songs.map((s) => s.end)), `${before[k].name} swapped and back`);
    assert.ok(Math.abs(back.shift + plan.shift) < 1e-9, "back by as much as it moved");
  }
});

test('a song already in the set can\'t be swapped in again; a set without song groups is refused', async () => {
  const d = await prepped();
  const project = path.join(d.root, 'Sessions & Temps', 'Sunday 12 06 26 Project');
  const built = await build(d, [song(d, 'Slow', 'stop'), song(d, 'Fast', 'stop')], project);
  const s = spans(built.xml);
  await assert.rejects(swapXml(built.xml, s, 0, { from: 'session', session: d.sessions.Fast, title: 'Fast' }, { project }), /"Fast" is already in the set/);
  const noGroups = built.xml.replace(/<GroupTrack /g, '<OtherTrack ').replace(/<\/GroupTrack>/g, '</OtherTrack>');
  await assert.rejects(swapXml(noGroups, s, 0, { from: 'session', session: d.sessions.Waltz, title: 'Waltz' }, { project }), /can't tell which group track holds "Slow"'s stems/);
});

test('a song from a session with return tracks swaps into a set without them; a set Live would not open is refused', async () => {
  const d = await prepped();
  const saved = async (file: string, n: number) => writeFile(file, gzipSync(withReturns(gunzipSync(await readFile(file)).toString('utf8'), n)));
  for (const f of [d.template, d.groupRef, d.sessions.Slow, d.sessions.Fast]) await saved(f, 0); // <Sends /> on every track, as Live saves it
  await saved(d.sessions.Waltz, 2);
  const project = path.join(d.root, 'Sessions & Temps', 'Sunday 12 06 26 Project');
  const built = await build(d, [song(d, 'Slow', 'stop'), song(d, 'Fast', 'stop')], project);
  const s = spans(built.xml);
  const plan = await swapXml(built.xml, s, 0, { from: 'session', session: d.sessions.Waltz, title: 'Waltz' }, { project, taken: new Map(built.copies) });
  const copied = inProject(project, built.copies, plan.copies);
  assert.deepEqual(sendCounts(plan.xml), { returns: 0, sends: [0] });
  assert.doesNotThrow(() => checkSwap(built.xml, plan, s, 0, project, copied));
  const bad = plan.xml.replace(/<Sends ?\/>/, '<Sends><TrackSendHolder Id="0" /></Sends>');
  assert.notEqual(bad, plan.xml);
  assert.throws(() => checkSwap(built.xml, { ...plan, xml: bad }, s, 0, project, copied), /doesn't have one send knob for each return track.*nothing was changed/);
  // Swapped back after a return track was added to the set: the old song's tracks get a knob for it.
  const now = withReturns(plan.xml.replace(/<Sends ?\/>/g, ''), 1);
  const back = await swapXml(now, spans(now), 0, { from: 'backup', xml: built.xml, songs: s, index: 0, title: 'Slow' }, { project });
  assert.deepEqual(sendCounts(back.xml), { returns: 1, sends: [1] });
});

test('the check stops a swap that went wrong before anything is written', async () => {
  const d = await prepped();
  const project = path.join(d.root, 'Sessions & Temps', 'Sunday 12 06 26 Project');
  const built = await build(d, [song(d, 'Slow', 'stop'), song(d, 'Fast', 'stop')], project);
  const s = spans(built.xml);
  const plan = await swapXml(built.xml, s, 0, { from: 'session', session: d.sessions.Waltz, title: 'Waltz' }, { project, taken: new Map(built.copies) });
  const copied = inProject(project, built.copies, plan.copies);
  assert.doesNotThrow(() => checkSwap(built.xml, plan, s, 0, project, copied));
  assert.throws(() => checkSwap(built.xml, plan, s, 0, project, inProject(project, built.copies)), /uses .*\.wav, which isn't there.*nothing was changed/, 'the new stems not copied yet');
  const moved = parseXml(plan.xml);
  const fast = findAll(moved, 'LiveSet/Locators/Locators/Locator').find((l) => value(l, 'Name') === 'Fast (A)')!;
  setValue(fast, 'Time', 999);
  assert.throws(() => checkSwap(built.xml, { ...plan, xml: serializeXml(moved) }, s, 0, project, copied), /"Fast \(A\)" isn't at beat/);
  assert.throws(() => checkSwap(built.xml, { ...plan, xml: plan.xml.replace('</Ableton>', '') }, s, 0, project, copied), /didn't read back/);
});

test('a song taken out (Remove) and put back gives the set as it was: first, middle and last', async () => {
  const d = await prepped();
  const project = path.join(d.root, 'Sessions & Temps', 'Sunday 12 06 26 Project');
  const built = await build(d, [song(d, 'Slow', 'stop'), song(d, 'Fast', 'stop'), song(d, 'Changes', 'stop')], project);
  const before = spans(built.xml);
  const files = filesOf(built.copies);
  const end = 4 + Math.max(...built.songs.map((s) => s.end));
  for (const k of [0, 1, 2]) {
    const removed = changeXml(built.xml, before, { do: 'remove', song: k }).xml;
    const now = spans(removed);
    assert.equal(now.length, 2);
    const plan = insertXml(removed, now, { xml: built.xml, songs: before, index: k, title: before[k].name });
    checkSwap(removed, plan, now, -1, project, inProject(project, built.copies));
    sameAs(heard(built.xml, files), heard(plan.xml, files), end, `${before[k].name} taken out and put back`);
  }
});

test('a song can\'t be put back when Ablecon can\'t tell where it goes, or it\'s already there', async () => {
  const d = await prepped();
  const project = path.join(d.root, 'Sessions & Temps', 'Sunday 12 06 26 Project');
  const built = await build(d, [song(d, 'Slow', 'stop'), song(d, 'Fast', 'stop'), song(d, 'Changes', 'stop')], project);
  const before = spans(built.xml);
  const noFast = changeXml(built.xml, before, { do: 'remove', song: 1 }).xml;
  const noFastNoChanges = changeXml(noFast, spans(noFast), { do: 'remove', song: 1 }).xml;
  assert.throws(() => insertXml(noFastNoChanges, spans(noFastNoChanges), { xml: built.xml, songs: before, index: 1, title: 'Fast' }), /"Changes", the song that came after "Fast", isn't in the set any more/);
  assert.throws(() => insertXml(built.xml, before, { xml: built.xml, songs: before, index: 1, title: 'Fast' }), /"Fast" is already in the set/);
});

test('a song put back or swapped back brings its tempo glide, time signature and shared-track automation along', async () => {
  const d = await prepped();
  const project = path.join(d.root, 'Sessions & Temps', 'Sunday 12 06 26 Project');
  const built = await build(d, [song(d, 'Slow', 'stop'), song(d, 'Fast', 'stop'), song(d, 'Changes', 'stop')], project);
  const plain = spans(built.xml);
  const fast = plain[1];
  const root = parseXml(built.xml);
  const main = find(root, 'LiveSet/MainTrack')!;
  const tid = find(main, 'DeviceChain/Mixer/Tempo/AutomationTarget')!.attrs.find(([k]) => k === 'Id')![1];
  const lane = (r: XmlElement, id: string) => find([...iter(find(r, 'LiveSet/MainTrack')!, 'AutomationEnvelope')].find((e) => value(e, 'EnvelopeTarget/PointeeId') === id)!, 'Automation/Events')!;
  const T = (x: XmlElement) => Number(x.attrs.find(([k]) => k === 'Time')![1]);
  const V = (x: XmlElement) => x.attrs.find(([k]) => k === 'Value')![1];
  const add = (events: XmlElement, tag: string, points: Array<[number, string]>) => {
    let id = 900;
    events.children.push(...points.map(([t, v]) => el(tag, { Id: String(id++), Time: String(t), Value: v })));
    events.children.sort((a, b) => T(a) - T(b));
  };
  add(lane(root, tid), 'FloatEvent', [[fast.start + 20, '128'], [fast.start + 30, '100'], [fast.end, '100']]);
  // A time signature lane of its own, changing inside Fast only.
  const envs = find(main, 'AutomationEnvelopes/Envelopes')!;
  const sig = parseXml(`<AutomationEnvelope Id="77"><EnvelopeTarget><PointeeId Value="999001" /></EnvelopeTarget><Automation><Events><EnumEvent Id="0" Time="-63072000" Value="201" /><EnumEvent Id="1" Time="${fast.start + 8}" Value="200" /><EnumEvent Id="2" Time="${fast.start + 12}" Value="201" /></Events></Automation></AutomationEnvelope>`);
  envs.children.push(sig);
  const xml = serializeXml(root);
  const heardAt = (x: string, id: string) => (t: number) => {
    const ev = lane(parseXml(x), id).children;
    const a = ev.filter((e) => T(e) <= t).at(-1)!;
    const b = ev.find((e) => T(e) > t);
    const [p, q] = [Number(V(a)), Number(b ? V(b) : V(a))];
    return a.tag === 'EnumEvent' || !b ? p : Math.round((p + ((q - p) * (t - T(a))) / (T(b) - T(a))) * 1e4) / 1e4;
  };
  const same = (after: string, what: string) => {
    for (const id of [tid, '999001']) {
      const [was, now] = [heardAt(xml, id), heardAt(after, id)];
      for (const t of [1, fast.start - 1, fast.start + 1, fast.start + 9, fast.start + 13, fast.start + 25, fast.start + 40, plain[2].start + 1]) assert.equal(now(t), was(t), `${what}: ${id === tid ? 'tempo' : 'time signature'} at beat ${t}`);
    }
  };
  const removed = changeXml(xml, plain, { do: 'remove', song: 1 }).xml;
  same(insertXml(removed, spans(removed), { xml, songs: plain, index: 1, title: 'Fast' }).xml, 'put back');
  // The last song, with a glide in the gap before it (as on Christmas Eve 2026): it's there again.
  const end = plain[2].start;
  const glide = parseXml(xml);
  const tempo = lane(glide, tid);
  tempo.children = tempo.children.filter((e) => !(Math.abs(T(e) - end) < 1e-6 && V(e) !== '70'));
  add(tempo, 'FloatEvent', [[end - 5, '100']]);
  const g = serializeXml(glide);
  const noLast = changeXml(g, plain, { do: 'remove', song: 2 }).xml;
  const again = insertXml(noLast, spans(noLast), { xml: g, songs: plain, index: 2, title: 'Changes' }).xml;
  for (const t of [end - 6, end - 4, end - 1, end + 1]) assert.equal(heardAt(again, tid)(t), heardAt(g, tid)(t), `gliding into the last song at beat ${t}`);
  const swapped = await swapXml(xml, plain, 1, { from: 'session', session: d.sessions.Waltz, title: 'Waltz' }, { project, taken: new Map(built.copies) });
  same((await swapXml(swapped.xml, spans(swapped.xml), 1, { from: 'backup', xml, songs: plain, index: 1, title: 'Fast' }, { project })).xml, 'swapped back');
});

test('in a set with a song twice, a removed song goes back where it was, or not at all', () => {
  const s = (name: string, start: number): SongSpan => ({ name, start, end: start + 80, stopAtEnd: true });
  const now = [s('Slow', 0), s('Slow', 100), s('Fast', 200), s('Slow', 300)];
  assert.throws(() => insertXml('<Ableton/>', now, { xml: '', songs: [s('Other', 0), s('Changes', 200), s('Slow', 300)], index: 1, title: 'Changes' }), /"Slow", the song that came after "Changes", is in the set more than once/);
});

test('a project copied from another computer: its sounds are found in the project though the saved paths are old', async () => {
  const d = await prepped();
  const project = path.join(d.root, 'copied');
  const built = await build(d, [song(d, 'Slow', 'stop'), song(d, 'Fast', 'stop')], project);
  const before = spans(built.xml);
  await mkdir(path.join(project, 'MultiTracks'), { recursive: true });
  for (const [, n] of built.copies) await writeFile(path.join(project, 'MultiTracks', n), 'x');
  const old = built.xml.replaceAll(`${project}/MultiTracks`, '/Volumes/Gone/MultiTracks');
  assert.notEqual(old, built.xml);
  const removed = changeXml(old, before, { do: 'remove', song: 0 }).xml;
  const plan = insertXml(removed, spans(removed), { xml: old, songs: before, index: 0, title: 'Slow' });
  checkSwap(removed, plan, spans(removed), -1, project, new Set());
});

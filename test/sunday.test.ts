// Build Sundays (Session Builder): reading the worship pastor's set email (src/cameron.ts), finding each
// song's prepped session (src/songmatch.ts), building the Sunday (src/sundaybuild.ts) exactly as Jeremy's
// build_sunday.py did (a copy is test/fixtures/build_sunday.py) but without its key changes, and building
// a whole service from an email (src/sundays.ts). On a made-up MultiTracks drive.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, writeFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterFromNote, parseEmail, parseLink } from '../src/cameron.ts';
import { downloads, matchSong } from '../src/songmatch.ts';
import { buildSunday, keyShift, type SetList } from '../src/sundaybuild.ts';
import { buildService, chooseVersions, outsideFiles, planEmail, type BuildProgress } from '../src/sundays.ts';
import { prepSong } from '../src/prepsongs.ts';
import { parseXml } from '../src/xmltree.ts';
import { difference, drive, finishedSunday, hasPython, referenceSet, sendCounts, songs, withReturns } from './multitracks-fixtures.ts';

const SCRIPT = path.resolve(import.meta.dirname, 'fixtures', 'build_sunday.py');

// ---- the email ---------------------------------------------------------------------------------------

const EMAIL = `Hi,
Here are the sets. All songs are as-is unless a note says otherwise.
Sunday, December 6

1. Slow (A), go straight into next song
https://www.multitracks.com/songs/Artist/Album/Slow/
2. Fast (Bb), fade into next song
https://www.multitracks.com/songs/Artist/Album[/Fast-(Live)/](https://www.multitracks.com/songs/Artist/Album/Fast/)
3. Changes (C). The outro is long, so fade the tracks out early.
https://www.multitracks.com/songs/Artist/Album/Changes/

Thursday, December 24: Christmas Eve

1. Waltz (D minor), stop at the end of the song
https://www.multitracks.com/songs/Artist/Album/Waltz-(feat.-Someone)/
2. Nowhere (E)
https://www.multitracks.com/songs/Nobody/Nothing/Nowhere/

Thanks
`;

test('the email: one service per heading, each song with its key, what follows it, and its link', () => {
  const sv = parseEmail(EMAIL, new Date('2026-11-24'));
  assert.deepEqual(sv.map((s) => [s.name, s.date]), [['Sunday 12 06 26', '2026-12-06'], ['Christmas Eve 12 24 26', '2026-12-24']]);
  assert.deepEqual(sv[0].songs.map((s) => [s.title, s.key, s.after, s.flag]), [
    ['Slow', 'A', 'flow', null], ['Fast', 'Bb', 'flow', null],
    ['Changes', 'C', 'stop', 'The outro is long, so fade the tracks out early.'],
  ]);
  assert.deepEqual(sv[0].songs[1].link, { artist: 'Artist', album: 'Album', song: 'Fast', url: 'https://www.multitracks.com/songs/Artist/Album/Fast/' }, 'the Markdown copy of the link wins');
  assert.deepEqual(sv[1].songs.map((s) => [s.title, s.key, s.after]), [['Waltz', 'Dm', 'stop'], ['Nowhere', 'E', 'stop']]);
  assert.equal(sv[1].songs[0].link!.song, 'Waltz (feat. Someone)', 'brackets in links are kept');
  assert.equal(parseEmail(EMAIL, new Date('2027-01-10'))[0].name, 'Sunday 12 06 26', 'a December email read in January is still this December');
  assert.equal(parseEmail(EMAIL, new Date('2026-03-01'))[0].date, '2026-12-06');
});

test("what follows a song comes from Cameron's note", () => {
  assert.deepEqual(afterFromNote(''), { after: 'stop', flag: null });
  for (const n of ['fade into next song', 'go straight into next song', 'Go straight into the next song.', 'flows into the next song']) assert.equal(afterFromNote(n).after, 'flow', n);
  assert.deepEqual(afterFromNote('stop at the end of the song'), { after: 'stop', flag: null });
  assert.deepEqual(afterFromNote('Fade out, ideally into an instrumental pad or loop.'), { after: 'stop', flag: 'Fade out, ideally into an instrumental pad or loop.' });
  const last = parseEmail('Sunday, May 3\n1. Slow (A), fade into next song\n', new Date('2026-04-01'))[0];
  assert.equal(last.songs[0].after, 'stop', 'the last song of a service always stops');
  assert.equal(parseLink('no link here'), null);
});

// ---- finding the songs --------------------------------------------------------------------------------

test("each song's prepped session is found from its link; ones that aren't there or aren't prepped say so", async () => {
  const d = await drive(songs);
  for (const name of ['Slow-Album-G-72.00bpm', 'Fast-Album-A-128.00bpm']) {
    await prepSong(d.config, d.dirs[name], `${name.split('-')[0]}.als`);
  }
  // A second download of Fast, from another album: the link's album decides.
  const other = path.join(d.root, 'Songs', 'Fast', 'Other Artist', 'Fast-Live Album-B-130.00bpm');
  await mkdir(other, { recursive: true });
  await writeFile(path.join(other, 'MultiTrack.als'), 'x');
  await writeFile(path.join(other, 'Fast-B-4:4-130.als'), 'x');
  const all = await downloads(d.root);
  const sv = parseEmail(EMAIL, new Date('2026-11-24'));
  const slow = matchSong(sv[0].songs[0], all);
  assert.equal(slow.download!.folder, 'Slow-Album-G-72.00bpm');
  assert.equal(path.basename(slow.session!), 'Slow.als');
  assert.equal(slow.sure, true);
  assert.equal(matchSong(sv[0].songs[1], all).download!.folder, 'Fast-Album-A-128.00bpm', 'the album in the link, not the other download');
  const changes = matchSong(sv[0].songs[2], all);
  assert.equal(changes.session, null);
  assert.match(changes.why, /Changes-Album-Bb-70\.00bpm isn't prepped yet/);
  const nowhere = matchSong(sv[1].songs[1], all);
  assert.deepEqual([nowhere.download, nowhere.why], [null, 'no download on the drive matches this song']);
});

// ---- the build, compared with build_sunday.py --------------------------------------------------------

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

test('a Sunday is built exactly as build_sunday.py builds it (with its key changes switched on)', { skip: hasPython ? false : 'python3 is not on this Mac' }, async () => {
  const d = await prepped();
  const set: SetList = {
    name: 'Sunday 12 06 26', template: d.template, group_reference: d.groupRef,
    songs: [
      { title: 'Slow', key: 'A', after: 'flow', session: d.sessions.Slow },
      { title: 'Fast', key: 'G', after: 'stop', session: d.sessions.Fast },
      { title: 'Changes', key: 'C', after: 'stop', session: d.sessions.Changes },
      { title: 'Waltz', key: 'E', after: 'stop', session: d.sessions.Waltz },
    ],
  };
  const out = path.join(d.root, 'out', 'Sunday 12 06 26 Project');
  await mkdir(out, { recursive: true });
  const ours = await buildSunday(set, { transpose: true, out });
  await writeFile(path.join(d.root, 'set.json'), JSON.stringify(set));
  execFileSync('python3', ['-I', SCRIPT, path.join(d.root, 'set.json'), '--out', out], { stdio: 'pipe' });
  const py = parseXml(gunzipSync(await readFile(path.join(out, 'Sunday 12 06 26.als'))).toString('utf8'));
  assert.equal(difference(py, parseXml(ours.xml)), null);
  assert.deepEqual(JSON.parse(await readFile(path.join(out, '.stem_copies.json'), 'utf8')), ours.copies, 'the same stems to copy');
  assert.deepEqual(ours.songs.map((s) => [s.title, s.shift, s.after]), [['Slow', 2, 'flow'], ['Fast', -2, 'stop'], ['Changes', 2, 'stop'], ['Waltz', 2, 'stop']]);
});

test('without key changes (Ablecon sets keys from Shepherd): stems untouched, locators name their own keys', async () => {
  const d = await prepped();
  const set: SetList = {
    name: 'Sunday 12 13 26', template: d.template, group_reference: d.groupRef,
    songs: [{ title: 'Slow', key: 'A', after: 'flow', session: d.sessions.Slow }, { title: 'Fast', key: 'G', after: 'stop', session: d.sessions.Fast }],
  };
  const r = await buildSunday(set);
  assert.deepEqual(r.songs.map((s) => [s.title, s.shift, s.sessionKey]), [['Slow', 0, 'G'], ['Fast', 0, 'A']]);
  const locators = [...r.xml.matchAll(/<Name Value="([^"]+ \([A-G][b#]?m?\))" \/>/g)].map((m) => m[1]);
  assert.deepEqual(locators, ['Slow (G)', 'Fast (A)']);
  assert.doesNotMatch(r.xml, /<PitchCoarse Value="-?[1-9]/, 'no clip transposed');
  assert.equal(keyShift('B', 'Bb'), -1);
  assert.equal(keyShift('C', 'F#'), -6, 'a tritone goes down');
});

test('a song session with return tracks goes into a Sunday without them, and the other way round: Live can open it', async () => {
  // Trust In God's session has two returns and the template none: the January 10 2027 set was "corrupt" to Live.
  const d = await prepped();
  const change = async (file: string, n: number, automate = false) => writeFile(file, gzipSync(withReturns(gunzipSync(await readFile(file)).toString('utf8'), n, automate)));
  await change(d.sessions.Slow, 2, true);
  const set = (name: string): SetList => ({
    name, template: d.template, group_reference: d.groupRef,
    songs: [{ title: 'Slow', key: 'G', after: 'stop', session: d.sessions.Slow }, { title: 'Fast', key: 'A', after: 'stop', session: d.sessions.Fast }],
  });
  await change(d.template, 0); // <Sends /> on every track, as Live saves it
  const none = await buildSunday(set('Sunday 01 10 27'));
  assert.deepEqual(sendCounts(none.xml), { returns: 0, sends: [0] });
  assert.doesNotMatch(none.xml, /<PointeeId Value="9000\d\d"/, 'no automation left of a send that is gone');

  await change(d.groupRef, 1);
  await change(d.sessions.Fast, 0);
  await writeFile(d.template, gzipSync(withReturns(referenceSet(d.refDir, path.join(d.root, 'Click and Guide Samples')), 3)));
  const three = await buildSunday(set('Sunday 01 17 27'));
  assert.deepEqual(sendCounts(three.xml), { returns: 3, sends: [3] });
  const ids = [...three.xml.matchAll(/<AutomationTarget Id="(\d+)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length, 'every knob has an id of its own');
});

// ---- building a service from the email ------------------------------------------------------------------

test('a service is built from the email: the session, the click sounds, a Collect All, the stems; never over one', async () => {
  const d = await prepped();
  const plan = await planEmail(d.root, EMAIL, new Date('2026-11-24'));
  const sunday = plan[0];
  assert.deepEqual(sunday.songs.map((s) => [s.title, s.sessionName, s.sessionKey, s.problem]), [
    ['Slow', 'Slow.als', 'G', null], ['Fast', 'Fast.als', 'A', null], ['Changes', 'Changes.als', 'Bb', null],
  ]);
  assert.match(plan[1].songs[1].problem!, /no MultiTracks download on the drive matches "Nowhere"/);
  await assert.rejects(buildService(d.root, plan[1], ['stop', 'stop'], () => {}), /Nowhere: no MultiTracks download/);

  const seen: Array<Partial<BuildProgress>> = [];
  const built = (await buildService(d.root, sunday, ['flow', 'stop', 'stop'], (p) => seen.push(p)))!;
  const project = path.join(d.root, 'Sessions & Temps', 'Sunday 12 06 26 Project');
  assert.equal(built.file, path.join(project, 'Sunday 12 06 26.als'));
  assert.deepEqual((await readdir(project)).sort(), ['.stem_copies.json', 'Ableton Project Info', 'MultiTracks', 'Samples', 'Sunday 12 06 26.als']);
  assert.equal((await readdir(path.join(project, 'MultiTracks'))).filter((f) => f.endsWith('.wav')).length, built.copies.length);
  assert.ok(existsSync(path.join(project, 'Samples', 'Imported', 'accent.wav')), 'the click sounds');
  assert.deepEqual((await outsideFiles(built.file)).map((f) => path.basename(f)), ['gone.wav'], 'Collect All: only the file that isn\'t on the drive points outside');
  assert.ok(existsSync(path.join(project, 'Samples', 'Imported', 'New Click -  Classic-quarter.wav')), 'the click sound from outside was collected');
  assert.ok(built.report.some((l) => /not on the drive: gone\.wav/.test(l)), built.report.join(' | '));
  assert.equal(seen.at(-1)!.state, 'done');
  assert.ok(seen.some((p) => p.state === 'copying' && p.total === built.copies.length));
  assert.equal(built.songs[0].after, 'flow', "Jeremy's choice of what follows each song is used");
  await assert.rejects(buildService(d.root, sunday, ['flow', 'stop', 'stop'], () => {}), /already built: Ablecon never saves over a session/);
  assert.equal((await planEmail(d.root, EMAIL, new Date('2026-11-24')))[0].exists, true);
});

test('an email without weekdays or song numbers is read too (December 27 2026: "December 27th 5 songs")', () => {
  const today = new Date('2026-12-22');
  const link = (s: string) => `https://www.multitracks.com/songs/Artist/Album/${s}/`;
  const email = `December 27th 3 songs\n\nThe Slow One (A)\n${link('The-Slow-One')}\n\nFast (Live) (Bb), fade into next song\n${link('Fast')}\n\nWaltz (Dm)\n${link('Waltz')}\n\nJanuary 3rd\nSlow (G)\ngo straight into next song\n${link('Slow')}\nChanges (C)\n${link('Changes')}\n`;
  const sv = parseEmail(email, today);
  assert.deepEqual(sv.map((s) => [s.name, s.date, s.warnings]), [['Sunday 12 27 26', '2026-12-27', []], ['Sunday 01 03 27', '2027-01-03', []]], 'the weekday comes from the date');
  assert.deepEqual(sv[0].songs.map((s) => [s.title, s.key, s.after, s.link?.song]), [['The Slow One', 'A', 'stop', 'The Slow One'], ['Fast (Live)', 'Bb', 'flow', 'Fast'], ['Waltz', 'Dm', 'stop', 'Waltz']]);
  assert.deepEqual(sv[1].songs.map((s) => [s.title, s.after]), [['Slow', 'flow'], ['Changes', 'stop']], 'a note on its own line counts');
  // A song Ablecon can't read (no key) is never dropped quietly.
  const missed = parseEmail(`December 27th 2 songs\nSlow (A)\n${link('Slow')}\nMystery\n${link('Mystery')}\n`, today)[0];
  assert.deepEqual(missed.warnings, ['The email says 2 songs, but Ablecon found 1', 'There\'s a link to "Mystery" but no "Title (Key)" line for it: that song isn\'t in the list']);
  for (const h of ['Sunday, December 27 - 1 song', 'December 27, 2026', 'Sunday December 27th (1 song)']) assert.equal(parseEmail(`${h}\nSlow (A)`, today)[0]?.name, 'Sunday 12 27 26', h);
  assert.equal(parseEmail('December 24: Christmas Eve\nSlow (A)', today)[0].name, 'Christmas Eve 12 24 26');
  assert.deepEqual(parseEmail('December 27 will be a short one\nSlow (A)', today), [], 'a sentence isn\'t a heading');
  assert.deepEqual(parseEmail('Sunday, December 27\nWe tried this (A)\n1. Slow (A)\n', today)[0].songs.map((s) => s.title), ['Slow'], 'with numbered songs, only those count');
});

test('a song that could be two downloads: Jeremy says which, and that one is built', async () => {
  const d = await prepped();
  const first = d.dirs['Slow-Album-G-72.00bpm'];
  const second = path.join(path.dirname(first), 'Slow-Album-A-72.00bpm');
  await cp(first, second, { recursive: true });
  const sunday = (await planEmail(d.root, EMAIL, new Date('2026-11-24')))[0];
  assert.match(sunday.songs[0].problem!, /more than one download fits/);
  assert.deepEqual(sunday.songs[0].choices.map((c) => c.folder).sort(), ['Slow-Album-A-72.00bpm', 'Slow-Album-G-72.00bpm']);
  assert.deepEqual(sunday.songs[1].choices, [], 'nothing to choose for a song that was found');
  await assert.rejects(buildService(d.root, sunday, ['flow', 'stop', 'stop'], () => {}), /more than one download fits/);
  const session = path.join(second, 'Slow.als');
  const chosen = chooseVersions(sunday, [session]);
  assert.deepEqual([chosen.songs[0].session, chosen.songs[0].sessionKey, chosen.songs[0].problem], [session, 'A', null]);
  assert.match(sunday.songs[0].problem!, /more than one/, 'the plan itself is as it was');
  assert.throws(() => chooseVersions(sunday, ['/somewhere/else.als']), /Slow: that isn't one of the versions/);
  assert.throws(() => chooseVersions(sunday, [null, session]), /Fast: that isn't one of the versions/);
  const built = (await buildService(d.root, chosen, ['flow', 'stop', 'stop'], () => {}))!;
  assert.ok(built.report.some((l) => /^Slow\b/.test(l)));
  assert.ok(built.copies.some(([from]) => from.startsWith(second + path.sep)) && !built.copies.some(([from]) => from.startsWith(first + path.sep)), 'its own stems');
});

test('a build cut short while copying stems is finished later; the session is not touched, and nothing is written when a stem is missing', async () => {
  const d = await prepped();
  const plan = async () => (await planEmail(d.root, EMAIL, new Date('2026-11-24')))[0];
  const project = path.join(d.root, 'Sessions & Temps', 'Sunday 12 06 26 Project');
  const file = path.join(project, 'Sunday 12 06 26.als');
  // A stem that isn't on the drive: said before anything is written.
  const stems = path.join(d.dirs['Fast-Album-A-128.00bpm'], 'MultiTracks');
  const [stem] = (await readdir(stems)).filter((f) => f.endsWith('.wav'));
  await rename(path.join(stems, stem), path.join(stems, 'away'));
  await assert.rejects(buildService(d.root, await plan(), ['flow', 'stop', 'stop'], () => {}), /isn't on the drive/);
  assert.equal(existsSync(file), false);
  await rename(path.join(stems, 'away'), path.join(stems, stem));
  // The drive goes away while copying.
  await assert.rejects(buildService(d.root, await plan(), ['flow', 'stop', 'stop'], (p) => { if (p.copied === 2) throw new Error('unplugged'); }), /unplugged/);
  const half = await plan();
  assert.equal(half.exists, true);
  assert.ok(half.unfinished > 0);
  const before = await readFile(file);
  const seen: Array<Partial<BuildProgress>> = [];
  await buildService(d.root, half, ['stop', 'stop', 'stop'], (p) => seen.push(p));
  assert.equal(seen.at(-1)!.state, 'done');
  assert.equal((await plan()).unfinished, 0);
  assert.deepEqual(await readFile(file), before, 'the session itself is as it was');
  await assert.rejects(buildService(d.root, await plan(), [], () => {}), /already built/);
  // Renamed by hand: another build there would change the stems it uses.
  await rename(file, path.join(project, 'Sunday 12 06 26 v1.als'));
  await assert.rejects(buildService(d.root, await plan(), ['flow', 'stop', 'stop'], () => {}), /already has a session in it \("Sunday 12 06 26 v1\.als"\)/);
});

test('stems named alike but for capitals are two files, not one (a Mac\'s disk ignores capitals)', async () => {
  const d = await prepped();
  const dir = path.join(d.dirs['Fast-Album-A-128.00bpm']);
  const session = path.join(dir, 'Fast.als');
  const xml = gunzipSync(await readFile(session)).toString('utf8');
  const name = /MultiTracks\/([^"]+\.wav)/.exec(xml)![1];
  const loud = name.toUpperCase().replace('.WAV', '.wav');
  assert.notEqual(loud, name);
  await rename(path.join(dir, 'MultiTracks', name), path.join(dir, 'MultiTracks', 'x'));
  await rename(path.join(dir, 'MultiTracks', 'x'), path.join(dir, 'MultiTracks', loud));
  await writeFile(session, gzipSync(xml.replaceAll(`MultiTracks/${name}`, `MultiTracks/${loud}`)));
  const r = await buildSunday({ name: 'Sunday 12 13 26', template: d.template, group_reference: d.groupRef,
    songs: [{ title: 'Slow', key: 'A', after: 'stop', session: d.sessions.Slow }, { title: 'Fast', key: 'G', after: 'stop', session }] });
  const names = r.copies.map(([, n]) => n.toLowerCase());
  assert.equal(new Set(names).size, names.length, names.join(', '));
  assert.ok(r.copies.some(([src]) => src.endsWith(loud)));
});

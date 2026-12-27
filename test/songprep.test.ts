// Song prep (src/songprep.ts, src/prepsongs.ts): Ablecon's version of Jeremy's prep_session.py
// (test/fixtures/prep_session.py, a copy of the script on his MultiTracks drive) must build exactly what
// the script builds. On made-up songs here: a slow 4/4, a fast 4/4, a 6/8, one with tempo changes, one
// already warped. (On his drive, 121 of 139 songs came out identical; the other 18 the script can't do.)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { colorFor, OFF_RE, prepSession, pyRound, wavInfo } from '../src/songprep.ts';
import { parseFolder, prepSong, previewPrep, suggestName, waitingSongs, saveNew } from '../src/prepsongs.ts';
import { parseXml, pyG, pyRepr, serializeXml } from '../src/xmltree.ts';
import { difference, drive, hasPython, referenceSet, slow44, songs, wav } from './multitracks-fixtures.ts';

const SCRIPT = path.resolve(import.meta.dirname, 'fixtures', 'prep_session.py');


test('each made-up song is built exactly as prep_session.py builds it', { skip: hasPython ? false : 'python3 is not on this Mac' }, async () => {
  const d = await drive(songs);
  for (const [folder, dir] of Object.entries(d.dirs)) {
    const out = path.join(d.root, `${folder}.py.als`);
    execFileSync('python3', ['-I', SCRIPT, d.ref, dir, '--out', out], { env: { ...process.env, DEVICE_SONG: dir, REF_DEVICE_SONG: d.refDir }, stdio: 'pipe' });
    const py = parseXml(gunzipSync(await readFile(out)).toString('utf8'));
    const ours = parseXml((await prepSession(d.ref, dir)).xml);
    assert.equal(difference(py, ours), null, folder);
  }
});

test('what a prepped song holds: stems ON and OFF, Sections, the click, the tempo map', async () => {
  const d = await drive(songs);
  const slow = await prepSession(d.ref, d.dirs['Slow-Album-G-72.00bpm']);
  assert.deepEqual(slow.tracks.map((t) => `${t.name}:${t.on ? 'on' : 'off'}`),
    ['Guide:on', 'Drums:off', 'Bass 2:off', 'Keys 1:on', 'EG 1:on', 'BGVS:off', 'Synth Pad:on', 'Loop:on'], 'no Click Track; the band plays drums, bass, vocals');
  assert.deepEqual(slow.sections, ['Intro', 'Verse 1', 'Ending'], 'one per named locator');
  assert.equal(slow.click, 'eighths', '72 bpm: eighths');
  assert.equal(slow.clickUntil, 20, 'until the Ending marker');
  assert.equal(Math.round(slow.lengthBeats * 1000) / 1000, 24, '20 s at 72 bpm');
  assert.match(slow.xml, /<EffectiveName Value="Guide" \/>/);
  assert.doesNotMatch(slow.xml, /Old Stem/, "the reference's own stems are gone");
  assert.match(slow.xml, /Songs\/Slow\/Artist\/Slow-Album-G-72\.00bpm\/Samples\/Imported\/accent\.wav/, "click sounds point at the song's own Samples");
  const fast = await prepSession(d.ref, d.dirs['Fast-Album-A-128.00bpm']);
  assert.equal(fast.click, 'quarters', '128 bpm: quarters');
  const changes = await prepSession(d.ref, d.dirs['Changes-Album-Bb-70.00bpm']);
  assert.equal(changes.tempoChanges, 4);
  const sixEight = await prepSession(d.ref, d.dirs['Waltz-Album-D-70.00bpm']);
  assert.deepEqual(sixEight.meter, [6, 8]);
  assert.match(sixEight.xml, /<Numerator Value="6" \/><Denominator Value="8" \/>/, 'click and sections in 6/8');
});

test('a 6/8 song with short bars of 3/8 is prepped: its bars as they are, the click straight through them', async () => {
  // Death Was Arrested has 17 of them. The script stopped on these songs.
  const SIX = 5 + 3 * 99, THREE = 2 + 3 * 99;
  const d = await drive({ 'Short-Album-C-72.00bpm': { ...slow44, meter: [[-63072000, SIX], [6, THREE], [7.5, SIX]] } });
  const r = await prepSession(d.ref, d.dirs['Short-Album-C-72.00bpm']);
  assert.deepEqual(r.meter, [6, 8]);
  const meters = [...r.xml.matchAll(/<EnumEvent Id="\d+" Time="([\d.-]+)" Value="(\d+)"/g)].map((m) => [Number(m[1]), Number(m[2])]);
  assert.deepEqual(meters, [[-63072000, SIX], [6, THREE], [7.5, SIX]]);
  const notes = (key: string) => [...r.xml.matchAll(/<KeyTrack[ >][\s\S]*?<\/KeyTrack>/g)].map((m) => m[0]).filter((k) => k.includes(`<MidiKey Value="${key}"`))
    .flatMap((k) => [...k.matchAll(/<MidiNoteEvent Time="([\d.]+)"/g)].map((m) => Number(m[1])));
  const accents = notes('60');
  assert.deepEqual(accents, accents.map((_, i) => i * 1.5), 'an accent every dotted quarter, none early or late after the short bar');
  assert.equal(accents.length + notes('61').length, r.clickUntil * 2, 'eighths all the way');
});

test('what the script stops on, Ablecon stops on too (but 6/8 with short bars), saying why', async () => {
  const d = await drive({
    'Three-Album-C-70.00bpm': { ...slow44, meter: [[-63072000, 2 + 2 * 99]] }, // 3/4
    'Mixed-Album-C-70.00bpm': { ...slow44, meter: [[-63072000, 5 + 3 * 99], [12, 3 + 2 * 99]] }, // 6/8 with 4/4 bars
    'Five-Album-C-70.00bpm': { ...slow44, meter: [[-63072000, 5 + 3 * 99], [12, 4 + 3 * 99]] }, // 6/8 with a 5/8 bar
    'WarpedChanges-Album-C-70.00bpm': { ...slow44, warped: true, tempo: [[-63072000, 70], [8, 76]] },
  });
  await assert.rejects(prepSession(d.ref, d.dirs['Three-Album-C-70.00bpm']), /STOP: song is not in 4\/4 or 6\/8 \[\(0\.0, 3, 4\)\] - needs a manual look/);
  await assert.rejects(prepSession(d.ref, d.dirs['Mixed-Album-C-70.00bpm']), /STOP: 6\/8 song with meter changes/);
  await assert.rejects(prepSession(d.ref, d.dirs['Five-Album-C-70.00bpm']), /STOP: 6\/8 song with meter changes/);
  await assert.rejects(prepSession(d.ref, d.dirs['WarpedChanges-Album-C-70.00bpm']), /STOP: pre-warped clips with tempo changes/);
  const broken = d.dirs['WarpedChanges-Album-C-70.00bpm'];
  await writeFile(path.join(broken, 'MultiTrack.als'), 'not a set');
  await assert.rejects(prepSession(d.ref, broken), /STOP: MultiTrack\.als in WarpedChanges-Album-C-70\.00bpm isn't a Live set Ablecon can read - needs a manual look/);
  const m4a = d.dirs['Three-Album-C-70.00bpm'];
  await writeFile(path.join(m4a, 'MultiTracks', 'Guide.m4a'), Buffer.from('not a wav'));
  await assert.rejects(wavInfo(path.join(m4a, 'MultiTracks', 'Guide.m4a')), /\.m4a stems \(Guide\.m4a\), not WAVs - needs a manual look/);
});

test('the rules Jeremy wrote down: which tracks are OFF, colours, rounding like Python', () => {
  for (const n of ['Drums', 'Drums (Live)', 'Drums 2', 'Bass', 'Synth Bass 2', 'AG', 'AG Group', 'Keys Group', 'Electric Piano', 'Piano 2', 'BGVS 1', 'BGVS FX', 'Choir', 'Vox FX', 'Vox Chop', 'Alto', 'Tenor 2', 'Soprano', 'Baritone']) {
    assert.ok(OFF_RE.test(n), n);
  }
  for (const n of ['Guide', 'Perc', 'Loop', 'FX', 'EG 1', 'Keys 1', 'Organ', 'Synth Pad', 'Strings', 'Oohs', 'Aux Drums']) assert.ok(!OFF_RE.test(n), n);
  assert.deepEqual(['Guide', 'Perc', 'Bass', 'EG 2', 'Choir', 'Keys 1'].map(colorFor), [13, 14, 2, 9, 17, 19]);
  assert.deepEqual([pyRound(2.5), pyRound(3.5), pyRound(2.4), pyRound(-0.5) + 0], [2, 4, 2, 0]);
  assert.deepEqual([pyRepr(76), pyRepr(0.5), pyRepr(1e21)], ['76.0', '0.5', '1e+21']);
  assert.deepEqual([pyG(0.5), pyG(1326.25), pyG(123.456789), pyG(1e6), pyG(70, 9), pyG(-63072000)], ['0.5', '1326.25', '123.457', '1e+06', '70', '-6.3072e+07']);
});

test('the XML is read and written back unchanged', () => {
  const x = referenceSet('/x');
  assert.equal(serializeXml(parseXml(x)), x.trimEnd());
});

// ---- Prep songs: what's waiting, the name, saving ---------------------------------------------------

test('songs waiting to be prepped are the MultiTracks downloads with no session yet', async () => {
  const d = await drive(songs);
  const waiting = await waitingSongs(d.root);
  assert.deepEqual(waiting.map((w) => `${w.song} | ${w.key} | ${w.bpm}`).sort(),
    ['Changes | Bb | 70', 'Fast | A | 128', 'Slow | G | 72', 'Waltz | D | 70', 'Warped | Ebm | 90'], 'not the reference (it has its session)');
  assert.deepEqual(parseFolder('All Hail King Jesus-Homecoming-E-74.00bpm'), { key: 'E', bpm: 74 });
  assert.deepEqual(parseFolder('Take You At Your Word-God Is Good-Db-172.50bpm'), { key: 'Db', bpm: 172.5 });
  assert.deepEqual(parseFolder('Lead Me'), { key: null, bpm: null });
  assert.equal(suggestName('All Hail King Jesus', 'E', { meter: [4, 4], tempo: 74, tempoChanges: 0 }), 'All Hail King Jesus-E-4:4-74.als');
  assert.equal(suggestName('Take You At Your Word', 'Db', { meter: [6, 8], tempo: 172.5, tempoChanges: 2 }), 'Take You At Your Word-Db-6:8-172 Take Tempo.als');
});

test('prepping saves next to MultiTrack.als with the click sounds, and never over a session', async () => {
  const d = await drive(songs);
  const dir = d.dirs['Changes-Album-Bb-70.00bpm'];
  const preview = await previewPrep(d.config, dir);
  assert.equal(preview.name, 'Changes-Bb-4:4-70 Take Tempo.als');
  assert.ok(preview.report.check.some((c) => /tempo changes 4 times: "Take Tempo" added/.test(c)));
  assert.deepEqual(await readdir(dir), ['MultiTrack.als', 'MultiTracks'], 'a preview saves nothing');
  const r = await prepSong(d.config, dir, preview.name);
  assert.equal(r.samplesCopied, 1);
  assert.ok(existsSync(path.join(dir, 'Samples', 'Imported', 'accent.wav')));
  assert.match(gunzipSync(await readFile(path.join(dir, preview.name))).toString('utf8'), /<EffectiveName Value="Keys 1" \/>/);
  await assert.rejects(prepSong(d.config, dir, preview.name), /already there: Ablecon never saves over a session/);
  await assert.rejects(prepSong(d.config, dir, 'MultiTrack.als'), /must end in \.als/);
  await assert.rejects(prepSong(d.config, dir, '../x.als'), /must end in \.als/);
  assert.equal((await waitingSongs(d.root)).some((w) => w.dir === dir), false, 'no longer waiting');
});

test('a track Ablecon doesn\'t know is ON, and a stem shorter than the rest, are flagged', async () => {
  const d = await drive({ 'Odd-Album-C-70.00bpm': { ...slow44, stems: ['Guide', 'Kazoo', 'Keys 1'] } });
  const dir = d.dirs['Odd-Album-C-70.00bpm'];
  await writeFile(path.join(dir, 'MultiTracks', 'Keys 1.wav'), wav(18));
  const p = await previewPrep(d.config, dir);
  assert.ok(p.report.check.some((c) => /Kazoo is ON: Ablecon doesn't know this track name/.test(c)), p.report.check.join(' | '));
  assert.ok(p.report.check.some((c) => /Keys 1 is 2 s shorter than the other stems/.test(c)), p.report.check.join(' | '));
});

test('saving does a Collect All: the click sounds from outside the song are copied in and used from there', async () => {
  const d = await drive(songs);
  const dir = d.dirs['Slow-Album-G-72.00bpm'];
  const r = await prepSong(d.config, dir, 'Slow-G-4:4-72.als');
  assert.equal(r.collected, 1);
  const copy = path.join(dir, 'Samples', 'Imported', 'New Click -  Classic-quarter.wav');
  assert.ok(existsSync(copy) && existsSync(`${copy}.asd`), 'copied, with its analysis file');
  const saved = gunzipSync(await readFile(path.join(dir, 'Slow-G-4:4-72.als'))).toString('utf8');
  assert.ok(saved.includes(`<RelativePathType Value="3" /><RelativePath Value="Samples/Imported/New Click -  Classic-quarter.wav" /><Path Value="${copy}" />`), 'the set uses the copy, relative to the song');
  assert.doesNotMatch(saved, /Click and Guide Samples\/Click Tracks/, 'nothing left pointing outside the song');
  assert.match(saved, /<Path Value="\/FOUNDATIONS-CLASSIC\.adg" \/>/, 'presets are not samples: left alone');
  assert.deepEqual(r.missing.map((m) => path.basename(m)), ['gone.wav']);
  assert.ok(r.check.some((c) => /1 file the set uses isn't on the drive: gone\.wav/.test(c)), r.check.join(' | '));
  // A second song reuses nothing of the first: each song gets its own copy.
  const r2 = await prepSong(d.config, d.dirs['Fast-Album-A-128.00bpm'], 'Fast-A-4:4-128.als');
  assert.equal(r2.collected, 1);
});

test('a song folder without "Ableton Project Info" gets one, or Live can\'t find the stems', async () => {
  const d = await drive(songs);
  await mkdir(path.join(d.refDir, 'Ableton Project Info'), { recursive: true });
  await writeFile(path.join(d.refDir, 'Ableton Project Info', 'Project8_1.cfg'), 'cfg');
  const dir = d.dirs['Fast-Album-A-128.00bpm'];
  const r = await prepSong(d.config, dir, 'Fast-A-4:4-128.als');
  assert.ok(existsSync(path.join(dir, 'Ableton Project Info', 'Project8_1.cfg')));
  assert.ok(r.check.some((c) => /had no "Ableton Project Info"/.test(c)), r.check.join(' | '));
  // A download that has one keeps its own.
  const other = d.dirs['Slow-Album-G-72.00bpm'];
  await mkdir(path.join(other, 'Ableton Project Info'));
  await writeFile(path.join(other, 'Ableton Project Info', 'Project8_1.cfg'), 'its own');
  const r2 = await prepSong(d.config, other, 'Slow-G-4:4-72.als');
  assert.equal(await readFile(path.join(other, 'Ableton Project Info', 'Project8_1.cfg'), 'utf8'), 'its own');
  assert.ok(!r2.check.some((c) => /Ableton Project Info/.test(c)));
});

test('prepping sets the levels too (Main at -6 dB), as set_levels.py did after it; silent stems are left alone', async () => {
  const d = await drive(songs);
  const dir = d.dirs['Slow-Album-G-72.00bpm'];
  // An ON stem that peaks at 0.25 (-12.04 dB): every instrument clip comes up 6.0 dB, Guide and click stay.
  const loud = wav(20);
  loud.writeInt16LE(8192, 44 + 2 * 1000);
  await writeFile(path.join(dir, 'MultiTracks', 'Keys 1.wav'), loud);
  const preview = await previewPrep(d.config, dir);
  assert.deepEqual(preview.report.levels && { peak: preview.report.levels.peak.toFixed(2), loud: preview.report.levels.loud, keys: preview.report.levels.gains['Keys 1'], drums: preview.report.levels.gains.Drums },
    { peak: '-12.04', loud: [], keys: 6, drums: 6 }, 'measured on the ON tracks, an even change on all of them, OFF ones too');
  assert.equal(preview.report.levels!.gains.Guide, undefined, 'never the Guide');
  const r = await prepSong(d.config, dir, preview.name);
  assert.equal(r.levels!.final.toFixed(2), '-6.04');
  const volumes = (xml: string) => Object.fromEntries([...xml.matchAll(/<EffectiveName Value="([^"]+)" \/>[\s\S]*?<SampleVolume Value="([^"]+)" \/>/g)].map((m) => [m[1], Number(m[2])]));
  const before = volumes(preview.result.xml);
  const after = volumes(gunzipSync(await readFile(path.join(dir, preview.name))).toString('utf8'));
  assert.ok(Math.abs(after['Keys 1'] - before['Keys 1'] * 10 ** 0.3) < 1e-9, 'Keys 1 up 6.0 dB in the saved session');
  assert.ok(Math.abs(after.Drums - before.Drums * 10 ** 0.3) < 1e-9, 'Drums (OFF) too');
  assert.equal(after.Guide, before.Guide, 'Guide untouched');
  // A song whose stems are silent: prepped all the same, levels left alone, and said so.
  const quiet = d.dirs['Fast-Album-A-128.00bpm'];
  const q = await prepSong(d.config, quiet, (await previewPrep(d.config, quiet)).name);
  assert.equal(q.levels, null);
  assert.ok(q.check.some((c) => /^levels not set: nothing is heard on the tracks that are ON/.test(c)), q.check.join(' | '));
});

test('Collect All on another Mac: a sound named at a path that isn\'t there, but already copied into the project, is used from there and not flagged', async () => {
  const { collectAll } = await import('../src/prepsongs.ts');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ablecon-collect-'));
  await mkdir(path.join(dir, 'Samples', 'Imported'), { recursive: true });
  await writeFile(path.join(dir, 'Samples', 'Imported', 'New Click -  Blip-accents.wav'), wav(0.1));
  const ref = (p: string, rel: string) => `<FileRef><RelativePathType Value="1" /><RelativePath Value="${rel}" /><Path Value="${p}" /></FileRef>`;
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<Ableton><LiveSet>${ref('/Users/someone/Music/Ableton/User Library/Samples/Imported/New Click -  Blip-accents.wav', 'Samples/Imported/New Click -  Blip-accents.wav')}${ref('/Users/someone/Gone.wav', 'Samples/Imported/Gone.wav')}</LiveSet></Ableton>`;
  const r = await collectAll(xml, dir);
  assert.deepEqual(r.missing, ['/Users/someone/Gone.wav'], 'only the one that really isn\'t anywhere');
  assert.equal(r.collected, 0);
  assert.match(r.xml, new RegExp(`<Path Value="${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/Samples/Imported/New Click -  Blip-accents.wav" />`), 'pointed at the copy in the project');
  assert.match(r.xml, /<RelativePathType Value="3" \/><RelativePath Value="Samples\/Imported\/New Click -  Blip-accents.wav" \/>/);
});

test('prepping reports its steps for the progress bar, measuring the levels as it goes', async () => {
  const d = await drive(songs);
  const dir = d.dirs['Slow-Album-G-72.00bpm'];
  const loud = wav(20);
  loud.writeInt16LE(8192, 44 + 2 * 1000);
  await writeFile(path.join(dir, 'MultiTracks', 'Keys 1.wav'), loud);
  const steps: Array<[string, number]> = [];
  const preview = await previewPrep(d.config, dir, (t, f) => steps.push([t, f]));
  await prepSong(d.config, dir, preview.name, (t, f) => steps.push([t, f]));
  const names = [...new Set(steps.map(([t]) => t))];
  assert.deepEqual(names, ['Building the song session', 'Measuring the levels', 'Copying the click sounds', 'Setting the levels, Collect All and saving']);
  assert.ok(steps.filter(([t]) => t === 'Measuring the levels').length > 2, 'the measuring moves along');
  assert.ok(steps.every(([, f]) => f >= 0 && f <= 1));
});

test('a session is saved whole or not at all, and macOS\'s "._" files aren\'t sessions', async () => {
  const d = await drive(songs);
  const dir = d.dirs['Fast-Album-A-128.00bpm'];
  await writeFile(path.join(dir, '._MultiTrack.als'), 'x');
  assert.ok((await waitingSongs(d.root)).some((w) => w.dir === dir), 'still waiting');
  const file = path.join(dir, 'Whole.als');
  await mkdir(`${file}.part`); // the save fails before it's whole
  await assert.rejects(saveNew(file, '<Ableton/>'));
  assert.equal(existsSync(file), false);
});

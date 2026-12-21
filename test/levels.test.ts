// Song levels (src/levels.ts): Ablecon's version of Jeremy's set_levels.py (test/fixtures/set_levels.py, a
// copy of the script on his MultiTracks drive). Made-up song sessions with stems whose loudest points are
// known, so the answers can be worked out by hand; and, where numpy is installed, the script itself run
// on them. (On his drive, every prepped song gave the same answer as the script.)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { applyLevels, levelSessions, planLevels, planSessionLevels, setLevels } from '../src/levels.ts';
import { find, findAll, parseXml, value } from '../src/xmltree.ts';
import { difference } from './multitracks-fixtures.ts';

const SCRIPT = path.resolve(import.meta.dirname, 'fixtures', 'set_levels.py');
const hasNumpy = spawnSync('python3', ['-c', 'import numpy'], { stdio: 'ignore' }).status === 0;

/** A PCM WAV: `peaks` puts one sample of that size at that frame (all channels), silence elsewhere. */
function pcm(frames: number, peaks: Record<number, number>, { bits = 16, ch = 1, extensible = false } = {}): Buffer {
  const bytes = bits / 8;
  const data = Buffer.alloc(frames * ch * bytes);
  const full = 2 ** (bits - 1);
  for (const [f, x] of Object.entries(peaks)) {
    for (let c = 0; c < ch; c++) data.writeIntLE(Math.round(x * full), (Number(f) * ch + c) * bytes, bytes);
  }
  const fmt = Buffer.alloc(extensible ? 40 : 16);
  fmt.writeUInt16LE(extensible ? 0xfffe : 1, 0);
  fmt.writeUInt16LE(ch, 2);
  fmt.writeUInt32LE(44100, 4);
  fmt.writeUInt32LE(44100 * ch * bytes, 8);
  fmt.writeUInt16LE(ch * bytes, 12);
  fmt.writeUInt16LE(bits, 14);
  if (extensible) {
    fmt.writeUInt16LE(22, 16);
    fmt.writeUInt16LE(bits, 18);
    fmt.writeUInt16LE(1, 24); // KSDATAFORMAT_SUBTYPE_PCM starts with 1
    Buffer.from('000000001000800000aa00389b71', 'hex').copy(fmt, 26);
  }
  const chunk = (id: string, b: Buffer) => Buffer.concat([Buffer.from(id, 'latin1'), Buffer.from(Uint32Array.of(b.length).buffer), b]);
  const body = Buffer.concat([Buffer.from('WAVE', 'latin1'), chunk('fmt ', fmt), chunk('data', data)]);
  return Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.from(Uint32Array.of(body.length).buffer), body]);
}

interface Clip { file: string; volume?: number; disabled?: boolean }
interface Track { name: string; on: boolean; volume?: number; clips: Clip[] }

function session(tracks: Track[]): string {
  const v = (tag: string, val: string | number) => `<${tag} Value="${val}" />`;
  const t = tracks.map((tr, i) => `<AudioTrack Id="${i + 1}"><Name>${v('EffectiveName', tr.name)}</Name><DeviceChain>
<Mixer><Speaker>${v('Manual', String(tr.on))}</Speaker><Volume>${v('Manual', tr.volume ?? 1)}</Volume></Mixer>
<MainSequencer><Sample><ArrangerAutomation><Events>${tr.clips.map((c, j) => `<AudioClip Id="${j}" Time="${j * 16}">
${c.disabled ? v('Disabled', 'true') : v('Disabled', 'false')}<SampleRef><FileRef>${v('RelativePath', `MultiTracks/${c.file}`)}</FileRef></SampleRef>
${v('SampleVolume', c.volume ?? 1)}</AudioClip>`).join('')}</Events></ArrangerAutomation></Sample></MainSequencer></DeviceChain></AudioTrack>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Ableton><LiveSet><Tracks>\n${t}\n</Tracks></LiveSet></Ableton>`;
}

async function song(tracks: Track[], stems: Record<string, Buffer>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ablecon-levels-'));
  await mkdir(path.join(dir, 'MultiTracks'));
  for (const [f, b] of Object.entries(stems)) await writeFile(path.join(dir, 'MultiTracks', f), b);
  const file = path.join(dir, 'Song-G-4:4-72.als');
  const xml = session(tracks);
  await writeFile(file, gzipSync(xml));
  return { dir, file, xml };
}

const volumes = (xml: string) => Object.fromEntries(findAll(parseXml(xml), 'LiveSet/Tracks/AudioTrack').map((t) =>
  [value(t, 'Name/EffectiveName'), findAll(t, 'DeviceChain/MainSequencer/Sample/ArrangerAutomation/Events/AudioClip').map((c) => Number(value(c, 'SampleVolume')))]));

// Even: the Main peaks at 0.25 (−12.04 dB), so everything comes up 6.0 dB, OFF tracks too; Guide and
// click (much louder) are neither measured nor changed.
const evenTracks: Track[] = [
  { name: 'Guide', on: true, clips: [{ file: 'Guide.wav' }] },
  { name: 'Click Track', on: true, clips: [{ file: 'Click.wav' }] },
  { name: 'Keys', on: true, clips: [{ file: 'Keys.wav', volume: 0.5 }] },
  { name: 'Pad', on: true, volume: 0.5, clips: [{ file: 'Pad.wav' }] },
  { name: 'Drums', on: false, clips: [{ file: 'Drums.wav' }] },
];
const evenStems = {
  'Guide.wav': pcm(4000, { 5: 0.99 }),
  'Click.wav': pcm(4000, { 6: 0.99 }),
  'Keys.wav': pcm(4000, { 10: 0.5 }, { bits: 24, ch: 2 }), // ×0.5 clip gain = 0.25
  'Pad.wav': pcm(3000, { 20: 0.25, 2999: 0.4 }, { extensible: true }), // ×0.5 track volume; its last frame is past the shortest stem
  'Drums.wav': pcm(4000, { 30: 0.99 }), // OFF: not measured
};

test('even change: the Main\'s loudest point to −6 dB, every instrument clip (ON and OFF) by the same amount', async () => {
  const s = await song(evenTracks, evenStems);
  const plan = await planLevels(s.xml, s.dir);
  assert.deepEqual(plan.measured, ['Keys', 'Pad'], 'ON instrument tracks only');
  assert.equal(plan.peak.toFixed(2), '-12.04');
  assert.deepEqual(plan.loud, []);
  assert.deepEqual(plan.gains, { Keys: 6, Pad: 6, Drums: 6 }, 'never Guide or Click Track');
  assert.equal(plan.final.toFixed(2), '-6.04', 'at or just under the target');
  const after = volumes(applyLevels(s.xml, plan.gains));
  assert.deepEqual(after.Guide, [1]);
  assert.deepEqual(after['Click Track'], [1]);
  assert.ok(Math.abs(after.Keys[0] - 0.5 * 10 ** 0.3) < 1e-12, 'relative to the clip\'s own gain');
  assert.ok(Math.abs(after.Drums[0] - 10 ** 0.3) < 1e-12);
});

const loudTracks: Track[] = [
    { name: 'Loop', on: true, clips: [{ file: 'Loop.wav' }] },
    { name: 'Keys', on: true, clips: [{ file: 'Keys.wav' }, { file: 'Keys2.wav' }, { file: 'Keys3.wav', disabled: true }] },
    { name: 'Pad', on: true, clips: [{ file: 'Pad.wav' }] },
  { name: 'Bass', on: false, clips: [{ file: 'Bass.wav' }] },
];
const loudStems = {
    'Loop.wav': pcm(2000, { 10: 0.9 }),
    'Keys.wav': pcm(2000, { 20: 0.05 }),
    'Keys2.wav': pcm(2000, { 20: 0.05 }), // two clips on one track add up: 0.1
    'Keys3.wav': pcm(2000, { 20: 0.9 }), // disabled: not heard
    'Pad.wav': pcm(2000, { 30: 0.1 }),
  'Bass.wav': pcm(2000, {}),
};

test('a loud part: the others go to −6.5 dB together, only the loud part comes down to make −6', async () => {
  const s = await song(loudTracks, loudStems);
  const plan = await planLevels(s.xml, s.dir);
  assert.deepEqual(plan.loud, ['Loop'], 'taking the Loop out drops the peak by far more than 3 dB; then nothing else stands out');
  assert.deepEqual(plan.gains, { Loop: -5.1, Keys: 13.5, Pad: 13.5, Bass: 13.5 });
  // others peak 0.1 = −20 dB → +13.5 = −6.5; the Loop at 0.9 (−0.92 dB) comes down 5.1 dB to just under −6.
  assert.ok(plan.final <= -6 && plan.final > -6.2, String(plan.final));
});

test('missing stems and nothing ON are said plainly', async () => {
  const s = await song([{ name: 'Keys', on: true, clips: [{ file: 'Gone.wav' }] }], {});
  await assert.rejects(planLevels(s.xml, s.dir), /a stem isn't there: MultiTracks\/Gone.wav/);
  const t = await song([{ name: 'Keys', on: false, clips: [{ file: 'Keys.wav' }] }], { 'Keys.wav': pcm(100, {}) });
  await assert.rejects(planLevels(t.xml, t.dir), /no instrument track is ON/);
});

test('a stem that isn\'t a 16/24-bit WAV is decoded (as the script did with ffmpeg)', { skip: existsSync('/usr/bin/afconvert') ? false : 'no afconvert' }, async () => {
  const s = await song(evenTracks, evenStems);
  const aif = path.join(s.dir, 'MultiTracks', 'Keys.aif');
  execFileSync('afconvert', ['-f', 'AIFF', '-d', 'BEI24', path.join(s.dir, 'MultiTracks', 'Keys.wav'), aif]);
  const plan = await planLevels(s.xml.replace('MultiTracks/Keys.wav', 'MultiTracks/Keys.aif'), s.dir);
  assert.equal(plan.peak.toFixed(2), '-12.04');
  assert.deepEqual(plan.gains, { Keys: 6, Pad: 6, Drums: 6 });
});

test('Set levels keeps the session as it was in its Backup folder; Check changes nothing', async () => {
  const s = await song(evenTracks, evenStems);
  const before = await readFile(s.file);
  await planSessionLevels(s.file);
  assert.deepEqual(await readFile(s.file), before);
  const r = await setLevels(s.file);
  assert.match(path.basename(r.backup), /^Song-G-4:4-72 \[\d{4}-\d\d-\d\d \d{6}\]\.als$/);
  assert.equal(path.dirname(r.backup), path.join(s.dir, 'Backup'));
  assert.deepEqual(await readFile(r.backup), before);
  const after = volumes(gunzipSync(await readFile(s.file)).toString('utf8'));
  assert.ok(Math.abs(after.Pad[0] - 10 ** 0.3) < 1e-12);
  assert.deepEqual((await readdir(s.dir)).sort(), ['Backup', 'MultiTracks', 'Song-G-4:4-72.als'], 'no temporary file left');
  const again = await planSessionLevels(s.file);
  assert.equal(again.peak.toFixed(2), '-6.04', 'measured again: at the target');
});

test('the Levels list: every prepped song session on the drive', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ablecon-levels-root-'));
  const dl = path.join(root, 'Songs', 'Song', 'Artist', 'Song-Album-G-72.00bpm');
  await mkdir(dl, { recursive: true });
  await writeFile(path.join(dl, 'MultiTrack.als'), '');
  await writeFile(path.join(dl, 'Song-G-4:4-72.als'), '');
  const list = await levelSessions(root);
  assert.deepEqual(list.map((x) => [x.song, x.name, x.folder]), [['Song', 'Song-G-4:4-72', 'Song-Album-G-72.00bpm']]);
});

test('the same answers and the same saved session as set_levels.py', { skip: hasNumpy ? false : 'numpy is not installed for python3' }, async () => {
  // (Python before 3.12 can't open an "extensible" WAV and asks ffmpeg instead: a plain one here.)
  const plainPad = { ...evenStems, 'Pad.wav': pcm(3000, { 20: 0.25, 2999: 0.4 }) };
  for (const [tracks, stems] of [[evenTracks, plainPad], [loudTracks, loudStems]] as const) {
    const s = await song(tracks as Track[], stems);
    const py = execFileSync('python3', ['-I', SCRIPT, s.file, '--dry-run'], { encoding: 'utf8' });
    const plan = await planLevels(s.xml, s.dir);
    assert.match(py, new RegExp(`current loudest point on Main: ${plan.peak.toFixed(2)} dB`));
    assert.match(py, new RegExp(`new loudest point on Main: ${plan.final.toFixed(2)} dB`));
    const copy = `${s.file}.py.als`;
    await cp(s.file, copy);
    execFileSync('python3', ['-I', SCRIPT, copy], { encoding: 'utf8' });
    await setLevels(s.file);
    // With numpy 2 the script writes a loud-part song's numbers as "np.float64(4.73…)" (its gain is a
    // numpy number); Ablecon writes the number itself, as the script did with numpy 1.
    const a = parseXml(gunzipSync(await readFile(copy)).toString('utf8').replace(/np\.float64\(([^)]*)\)/g, '$1'));
    const b = parseXml(gunzipSync(await readFile(s.file)).toString('utf8'));
    assert.equal(difference(a, b), null);
    assert.ok(find(b, 'LiveSet/Tracks'));
  }
});

test('one track ON (or the others silent) is not a loud part: an even change, not +230 dB on the rest', async () => {
  // set_levels.py called the only ON track a loud part and turned "the others" up from silence to −6.5 dB.
  const s = await song([
    { name: 'Loop', on: true, clips: [{ file: 'Loop.wav' }] },
    { name: 'Drums', on: false, clips: [{ file: 'Drums.wav' }] },
  ], { 'Loop.wav': pcm(1000, { 10: 0.25 }), 'Drums.wav': pcm(1000, { 10: 0.9 }) });
  const one = await planLevels(s.xml, s.dir);
  assert.deepEqual(one.loud, []);
  assert.deepEqual(one.gains, { Loop: 6, Drums: 6 });
  const t = await song([
    { name: 'Loop', on: true, clips: [{ file: 'Loop.wav' }] },
    { name: 'Pad', on: true, clips: [{ file: 'Pad.wav' }] },
  ], { 'Loop.wav': pcm(1000, { 10: 0.25 }), 'Pad.wav': pcm(1000, {}) });
  const silent = await planLevels(t.xml, t.dir);
  assert.deepEqual(silent.loud, []);
  assert.deepEqual(silent.gains, { Loop: 6, Pad: 6 });
});

test('an .m4a stem is decoded too', { skip: existsSync('/usr/bin/afconvert') ? false : 'no afconvert' }, async () => {
  // afconvert writes its float WAV as "extensible": that has to be read (Jeremy's drive has .m4a stems).
  const s = await song([{ name: 'Keys', on: true, clips: [{ file: 'Keys.m4a' }] }], { 'Keys.wav': pcm(44100, Object.fromEntries(Array.from({ length: 44100 }, (_, i) => [i, 0.25 * Math.sin(i / 10)])), { ch: 2 }) });
  execFileSync('afconvert', ['-f', 'm4af', '-d', 'aac', path.join(s.dir, 'MultiTracks', 'Keys.wav'), path.join(s.dir, 'MultiTracks', 'Keys.m4a')]);
  const plan = await planLevels(s.xml, s.dir);
  assert.ok(Math.abs(plan.peak - -12.04) < 1, String(plan.peak));
});

test('a clip far shorter than the stems on an ON track: Ablecon says so instead of measuring only that far', async () => {
  // Jeremy's "Fear Is Not My Future" has a Tempo track ON with a 4 s recording: the script cut the whole
  // song to 4 s and would have turned it up by 68 dB.
  const s = await song([
    { name: 'Keys', on: true, clips: [{ file: 'Keys.wav' }] },
    { name: 'Tempo', on: true, clips: [{ file: 'Take.wav' }] },
  ], { 'Keys.wav': pcm(44100 * 10, { 300000: 0.5 }), 'Take.wav': pcm(44100 * 2, {}) });
  await assert.rejects(planLevels(s.xml, s.dir), /^Error: Tempo's clip Take\.wav is much shorter than the stems \(2 s of 10 s\)/);
});

test('silence isn\'t turned up: with nothing heard on the ON tracks, no levels are set', async () => {
  const s = await song([{ name: 'Keys', on: true, clips: [{ file: 'Keys.wav' }] }, { name: 'Drums', on: false, clips: [{ file: 'Drums.wav' }] }],
    { 'Keys.wav': pcm(1000, {}), 'Drums.wav': pcm(1000, { 10: 0.9 }) });
  await assert.rejects(planLevels(s.xml, s.dir), /nothing is heard on the tracks that are ON/);
});

test('loud parts always leave at least two other tracks (Forever and Ever Amen, Dec 21: three ON, two taken as loud parts, the third +22.6 dB)', async () => {
  // As set_levels.py does since Dec 21: Strings (loudest) is a loud part; Organ isn't, because then only
  // Keys 1 would be left as "the others" and turned up to -6.5 dB on its own.
  const tracks: Track[] = [
    { name: 'Organ', on: true, clips: [{ file: 'Organ.wav' }] },
    { name: 'Keys 1', on: true, clips: [{ file: 'Keys.wav' }] },
    { name: 'Strings', on: true, clips: [{ file: 'Strings.wav' }] },
    { name: 'Drums', on: false, clips: [{ file: 'Drums.wav' }] },
  ];
  const s = await song(tracks, {
    'Organ.wav': pcm(2000, { 10: 0.2 }),
    'Keys.wav': pcm(2000, { 20: 0.02 }),
    'Strings.wav': pcm(2000, { 30: 0.6 }),
    'Drums.wav': pcm(2000, {}),
  });
  const plan = await planLevels(s.xml, s.dir);
  assert.deepEqual(plan.loud, ['Strings'], 'only Strings');
  assert.equal(plan.gains.Organ, plan.gains['Keys 1'], 'Organ goes with the others');
  assert.equal(plan.gains.Drums, plan.gains['Keys 1'], 'and the OFF tracks with them');
  assert.ok(plan.gains['Keys 1'] < 20, `others ${plan.gains['Keys 1']} dB`);
  assert.ok(plan.final <= -6 && plan.final > -6.2, String(plan.final));
});

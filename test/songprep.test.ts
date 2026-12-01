// Song prep (src/songprep.ts, src/prepsongs.ts): Ablecon's version of Jeremy's prep_session.py
// (test/fixtures/prep_session.py, a copy of the script on his MultiTracks drive) must build exactly what
// the script builds. On made-up songs here: a slow 4/4, a fast 4/4, a 6/8, one with tempo changes, one
// already warped. (On his drive, 121 of 139 songs came out identical; the other 18 the script can't do.)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { colorFor, OFF_RE, prepSession, pyRound, wavInfo } from '../src/songprep.ts';
import { parseFolder, prepSong, previewPrep, suggestName, waitingSongs } from '../src/prepsongs.ts';
import { parseXml, pyG, pyRepr, serializeXml, type XmlElement } from '../src/xmltree.ts';

const SCRIPT = path.resolve(import.meta.dirname, 'fixtures', 'prep_session.py');

// ---- made-up files ----------------------------------------------------------------------------

/** A WAV file: `secs` of silence. */
function wav(secs: number, rate = 8000, channels = 1, bits = 16): Buffer {
  const frames = Math.round(secs * rate);
  const data = frames * channels * (bits / 8);
  const b = Buffer.alloc(44 + data);
  b.write('RIFF', 0, 'latin1');
  b.writeUInt32LE(36 + data, 4);
  b.write('WAVEfmt ', 8, 'latin1');
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(channels, 22);
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * channels * (bits / 8), 28);
  b.writeUInt16LE(channels * (bits / 8), 32);
  b.writeUInt16LE(bits, 34);
  b.write('data', 36, 'latin1');
  b.writeUInt32LE(data, 40);
  return b;
}

const v = (tag: string, value: string | number) => `<${tag} Value="${value}" />`;

/** Jeremy's reference prepped song, cut down to what the prep uses. */
function referenceSet(refDir: string, clickDir = '/nowhere/Click and Guide Samples'): string {
  const sectionClip = (id: number, start: number, end: number, name: string) => `
					<MidiClip Id="${id}" Time="${start}">
						${v('CurrentStart', start)}${v('CurrentEnd', end)}
						<Loop>${v('LoopStart', 0)}${v('LoopEnd', 100)}${v('StartRelative', start)}${v('OutMarker', 100)}${v('HiddenLoopEnd', 100)}</Loop>
						${v('Name', name)}
						<ScrollerTimePreserver>${v('LeftTime', start)}${v('RightTime', end)}</ScrollerTimePreserver>
						<TimeSignature><TimeSignatures><RemoteableTimeSignature Id="0">${v('Numerator', 4)}${v('Denominator', 4)}${v('Time', 0)}</RemoteableTimeSignature></TimeSignatures></TimeSignature>
					</MidiClip>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<Ableton MajorVersion="5" Creator="Ableton Live 12.4.16">
	<LiveSet>
		${v('NextPointeeId', 500)}
		<Tracks>
			<MidiTrack Id="10">
				<Name>${v('EffectiveName', 'Sections')}${v('UserName', 'Sections')}</Name>
				<DeviceChain><MainSequencer><ClipTimeable><ArrangerAutomation><Events>${sectionClip(0, 0, 8, 'Intro')}${sectionClip(1, 8, 40, 'Verse 1')}
				</Events></ArrangerAutomation></ClipTimeable></MainSequencer></DeviceChain>
			</MidiTrack>
			<MidiTrack Id="11">
				<Name>${v('EffectiveName', 'Click Foundations')}${v('UserName', 'Click Foundations')}</Name>
				<DeviceChain>
					<DeviceChain><Devices><DrumGroupDevice><SampleRef><FileRef>${v('RelativePath', 'Samples/Imported/accent.wav')}${v('Path', `${refDir}/Samples/Imported/accent.wav`)}</FileRef></SampleRef><SampleRef><FileRef>${v('RelativePathType', 1)}${v('RelativePath', '../../../../Click and Guide Samples/Click Tracks/New Click -  Classic-quarter.wav')}${v('Path', `${clickDir}/Click Tracks/New Click -  Classic-quarter.wav`)}</FileRef></SampleRef><SampleRef><FileRef>${v('RelativePathType', 1)}${v('RelativePath', '../gone.wav')}${v('Path', `${clickDir}/gone.wav`)}</FileRef></SampleRef><SampleRef><FileRef>${v('RelativePathType', 1)}${v('Path', '/FOUNDATIONS-CLASSIC.adg')}</FileRef></SampleRef></DrumGroupDevice></Devices></DeviceChain>
					<MainSequencer><ClipTimeable><ArrangerAutomation><Events>
					<MidiClip Id="0" Time="0">
						${v('CurrentStart', 0)}${v('CurrentEnd', 100)}
						<Loop>${v('LoopStart', 0)}${v('LoopEnd', 100)}${v('StartRelative', 0)}${v('OutMarker', 100)}${v('HiddenLoopEnd', 100)}</Loop>
						${v('Name', '')}
						<ScrollerTimePreserver>${v('LeftTime', 0)}${v('RightTime', 100)}</ScrollerTimePreserver>
						<TimeSignature><TimeSignatures><RemoteableTimeSignature Id="0">${v('Numerator', 4)}${v('Denominator', 4)}${v('Time', 0)}</RemoteableTimeSignature></TimeSignatures></TimeSignature>
						<Notes>
							<KeyTracks>
								<KeyTrack Id="0"><Notes><MidiNoteEvent Time="0" Duration="0.25" Velocity="100" OffVelocity="64" NoteId="1" /></Notes>${v('MidiKey', 60)}</KeyTrack>
								<KeyTrack Id="1"><Notes><MidiNoteEvent Time="1" Duration="0.25" Velocity="100" OffVelocity="64" NoteId="2" /></Notes>${v('MidiKey', 61)}</KeyTrack>
							</KeyTracks>
							<NoteIdGenerator>${v('NextId', 3)}</NoteIdGenerator>
						</Notes>
					</MidiClip>
					</Events></ArrangerAutomation></ClipTimeable></MainSequencer>
				</DeviceChain>
			</MidiTrack>
			<AudioTrack Id="12">
				<Name>${v('EffectiveName', 'Guide')}${v('UserName', 'Guide')}</Name>
				${v('Color', 13)}
				<AutomationEnvelopes><Envelopes /></AutomationEnvelopes>
				<DeviceChain>
					<Mixer><Speaker>${v('Manual', 'true')}<AutomationTarget Id="40"><LockEnvelope Value="0" /></AutomationTarget></Speaker>
					<Volume>${v('Manual', 1)}<AutomationTarget Id="41"><LockEnvelope Value="0" /></AutomationTarget></Volume></Mixer>
					<MainSequencer><Sample><ArrangerAutomation><Events>
					<AudioClip Id="0" Time="0">
						${v('CurrentStart', 0)}${v('CurrentEnd', 100)}
						<Loop>${v('LoopStart', 0)}${v('LoopEnd', 100)}${v('OutMarker', 100)}${v('HiddenLoopEnd', 100)}</Loop>
						${v('Name', 'Guide')}${v('Color', 13)}
						<ScrollerTimePreserver>${v('LeftTime', 0)}${v('RightTime', 100)}</ScrollerTimePreserver>
						<SampleRef>
							<FileRef>${v('RelativePath', 'MultiTracks/Guide.wav')}${v('Path', `${refDir}/MultiTracks/Guide.wav`)}${v('OriginalFileSize', 1)}${v('OriginalCrc', 1)}</FileRef>
							${v('LastModDate', 1)}${v('DefaultDuration', 1)}${v('DefaultSampleRate', 44100)}
						</SampleRef>
						<WarpMarkers><WarpMarker Id="0" SecTime="0" BeatTime="0" /></WarpMarkers>
						${v('IsWarped', 'true')}
					</AudioClip>
					</Events></ArrangerAutomation></Sample></MainSequencer>
				</DeviceChain>
			</AudioTrack>
			<AudioTrack Id="13"><Name>${v('EffectiveName', 'Old Stem')}</Name></AudioTrack>
		</Tracks>
		<MainTrack>
			<AutomationEnvelopes><Envelopes>
				<AutomationEnvelope Id="0"><EnvelopeTarget>${v('PointeeId', 9)}</EnvelopeTarget><Automation><Events><EnumEvent Id="3" Time="-63072000" Value="201" /><EnumEvent Id="4" Time="64" Value="200" /></Events></Automation></AutomationEnvelope>
				<AutomationEnvelope Id="1"><EnvelopeTarget>${v('PointeeId', 8)}</EnvelopeTarget><Automation><Events><FloatEvent Id="5" Time="-63072000" Value="74" /><FloatEvent Id="6" Time="64" Value="80" /></Events></Automation></AutomationEnvelope>
			</Envelopes></AutomationEnvelopes>
			<DeviceChain><Mixer>
				<Tempo>${v('Manual', 74)}<AutomationTarget Id="8"><LockEnvelope Value="0" /></AutomationTarget></Tempo>
				<TimeSignature>${v('Manual', 201)}<AutomationTarget Id="9"><LockEnvelope Value="0" /></AutomationTarget></TimeSignature>
			</Mixer></DeviceChain>
		</MainTrack>
		<Transport>${v('LoopStart', 4)}${v('LoopLength', 16)}${v('CurrentTime', 12)}</Transport>
		<Locators><Locators>
			<Locator Id="0">${v('LomId', 0)}${v('Time', 0)}${v('Name', 'Intro')}${v('Annotation', '')}</Locator>
		</Locators></Locators>
		<TimeSelection>${v('AnchorTime', 0)}${v('OtherTime', 4)}</TimeSelection>
	</LiveSet>
</Ableton>
`;
}

interface Song {
  tempo: Array<[number, number]>; // MultiTracks' tempo events (the first at -63072000)
  meter: Array<[number, number]>; // time signature events: [time, Live's value (201 = 4/4, 5 + 3*99 = 6/8)]
  warped: boolean;
  secs: number; // the stems' length
  locators: Array<[number, string]>;
  stems: string[];
}

/** MultiTracks' own MultiTrack.als for a song (Live 8 format: automation inside the parameter). */
function multiTrackSet(s: Song): string {
  const tempoEv = s.tempo.map(([t, x]) => `<FloatEvent Time="${t}" Value="${x}" />`).join('');
  const meterEv = s.meter.map(([t, x]) => `<EnumEvent Time="${t}" Value="${x}" />`).join('');
  const end = s.warped ? (s.secs * s.tempo[0][1]) / 60 : s.secs;
  const track = (n: string, id: number) => `
      <AudioTrack Id="${id}">
        <Name>${v('EffectiveName', n)}</Name>
        <DeviceChain><MainSequencer><Sample><ArrangerAutomation><Events>
          <AudioClip Time="0">
            ${v('CurrentStart', 0)}${v('CurrentEnd', end)}
            <SampleRef><FileRef>${v('Name', `${n}.wav`)}</FileRef></SampleRef>
            <WarpMarkers><WarpMarker SecTime="0" BeatTime="0" /><WarpMarker SecTime="${s.secs}" BeatTime="${end}" /></WarpMarkers>
            ${v('IsWarped', s.warped ? 'true' : 'false')}
          </AudioClip>
        </Events></ArrangerAutomation></Sample></MainSequencer></DeviceChain>
      </AudioTrack>`;
  return `<?xml version="1.0" encoding="utf-8"?>
<Ableton MajorVersion="4" Creator="Ableton Live 8.4.2">
  <LiveSet>
    <Tracks>${track('Click Track', 1)}${s.stems.map((n, i) => track(n, i + 2)).join('')}
    </Tracks>
    <MasterTrack><DeviceChain><Mixer>
      <Tempo>${v('Manual', s.tempo[0][1])}<ArrangerAutomation><Events>${tempoEv}</Events></ArrangerAutomation></Tempo>
      <TimeSignature>${v('Manual', s.meter[0][1])}<ArrangerAutomation><Events>${meterEv}</Events></ArrangerAutomation></TimeSignature>
    </Mixer></DeviceChain></MasterTrack>
    <Locators><Locators>${s.locators.map(([t, n], i) => `<Locator Id="${i}">${v('Time', t)}${v('Name', n)}</Locator>`).join('')}</Locators></Locators>
  </LiveSet>
</Ableton>
`;
}

/** A MultiTracks folder like Jeremy's drive: Songs/<Song>/<Artist>/<Song>-<Album>-<Key>-<bpm>bpm. */
async function drive(songs: Record<string, Song>) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'ablecon-prep-'));
  const refDir = path.join(root, 'Songs', 'Reference', 'Artist', 'Reference-Album-E-74.00bpm');
  await mkdir(path.join(refDir, 'Samples', 'Imported'), { recursive: true });
  await writeFile(path.join(refDir, 'Samples', 'Imported', 'accent.wav'), wav(0.1));
  const ref = path.join(refDir, 'Reference-E-4:4-74.als');
  const clickDir = path.join(root, 'Click and Guide Samples');
  await mkdir(path.join(clickDir, 'Click Tracks'), { recursive: true });
  await writeFile(path.join(clickDir, 'Click Tracks', 'New Click -  Classic-quarter.wav'), wav(0.2));
  await writeFile(path.join(clickDir, 'Click Tracks', 'New Click -  Classic-quarter.wav.asd'), 'analysis');
  await writeFile(ref, gzipSync(referenceSet(refDir, clickDir)));
  await writeFile(path.join(refDir, 'MultiTrack.als'), gzipSync(multiTrackSet(songs[Object.keys(songs)[0]])));
  const dirs: Record<string, string> = {};
  for (const [folder, s] of Object.entries(songs)) {
    const dir = path.join(root, 'Songs', folder.split('-')[0], 'Artist', folder);
    await mkdir(path.join(dir, 'MultiTracks'), { recursive: true });
    await writeFile(path.join(dir, 'MultiTrack.als'), gzipSync(multiTrackSet(s)));
    for (const n of ['Click Track', ...s.stems]) await writeFile(path.join(dir, 'MultiTracks', `${n}.wav`), wav(s.secs));
    dirs[folder] = dir;
  }
  return { root, ref, refDir, dirs, config: { root, reference: path.relative(root, ref) } };
}

const stems = ['Guide', 'Drums', 'Bass 2', 'Keys 1', 'EG 1', 'BGVS', 'Synth Pad', 'Loop'];
const slow44: Song = {
  tempo: [[-63072000, 72]], meter: [[-63072000, 201]], warped: false, secs: 20,
  locators: [[0, 'Intro'], [8, 'Verse 1'], [16, ''], [20, 'Ending']], stems,
};
const songs: Record<string, Song> = {
  'Slow-Album-G-72.00bpm': slow44,
  'Fast-Album-A-128.00bpm': { ...slow44, tempo: [[-63072000, 128]], locators: [[0, 'Intro'], [12, 'Chorus'], [30, 'Ending']] },
  'Waltz-Album-D-70.00bpm': { ...slow44, tempo: [[-63072000, 70]], meter: [[-63072000, 5 + 3 * 99]], locators: [[0, 'Intro'], [6, 'Verse']] },
  'Changes-Album-Bb-70.00bpm': { ...slow44, tempo: [[-63072000, 70], [8, 70], [8, 76], [16, 76], [16, 68]], locators: [[0, 'Intro'], [8, 'Chorus'], [16, 'Bridge']] },
  'Warped-Album-Ebm-90.00bpm': { ...slow44, tempo: [[-63072000, 90]], warped: true },
};

// ---- the comparison with the script ----------------------------------------------------------------

const num = (s: string) => (/^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(s) ? Number(s) : NaN);
function difference(a: XmlElement, b: XmlElement, where = ''): string | null {
  if (a.tag !== b.tag) return `${where}: <${a.tag}> vs <${b.tag}>`;
  const here = `${where}/${a.tag}`;
  const aa = new Map(a.attrs);
  const bb = new Map(b.attrs);
  for (const k of new Set([...aa.keys(), ...bb.keys()])) {
    const x = aa.get(k) ?? '';
    const y = bb.get(k) ?? '';
    if (x === y) continue;
    if (!Number.isNaN(num(x)) && Math.abs(num(x) - num(y)) <= 1e-9 * Math.max(1, Math.abs(num(x)))) continue;
    return `${here} @${k}: ${JSON.stringify(x)} vs ${JSON.stringify(y)}`;
  }
  if (a.children.length !== b.children.length) return `${here}: ${a.children.length} vs ${b.children.length} children`;
  for (let i = 0; i < a.children.length; i++) {
    const d = difference(a.children[i], b.children[i], `${here}[${i}]`);
    if (d) return d;
  }
  return null;
}

const hasPython = spawnSync('python3', ['-c', 'import xml.etree.ElementTree'], { stdio: 'ignore' }).status === 0;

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

test('what the script stops on, Ablecon stops on too, saying why', async () => {
  const d = await drive({
    'Three-Album-C-70.00bpm': { ...slow44, meter: [[-63072000, 2 + 2 * 99]] }, // 3/4
    'Mixed-Album-C-70.00bpm': { ...slow44, meter: [[-63072000, 5 + 3 * 99], [12, 2 + 3 * 99]] }, // 6/8 with a 3/8 bar
    'WarpedChanges-Album-C-70.00bpm': { ...slow44, warped: true, tempo: [[-63072000, 70], [8, 76]] },
  });
  await assert.rejects(prepSession(d.ref, d.dirs['Three-Album-C-70.00bpm']), /STOP: song is not in 4\/4 or 6\/8 \[\(0\.0, 3, 4\)\] - needs a manual look/);
  await assert.rejects(prepSession(d.ref, d.dirs['Mixed-Album-C-70.00bpm']), /STOP: 6\/8 song with meter changes/);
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

// A made-up MultiTracks drive for the tests (no real songs: the repo is public): MultiTracks' own
// MultiTrack.als files with silent WAV stems, Jeremy's reference prepped song cut down to what the prep
// and the Sunday build use, and a finished Sunday's group track. Used by test/songprep.test.ts and
// test/sunday.test.ts.

import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { find, iter, parseXml, serializeXml, value, type XmlElement } from '../src/xmltree.ts';

// ---- made-up files ----------------------------------------------------------------------------

/** A WAV file: `secs` of silence. */
export function wav(secs: number, rate = 8000, channels = 1, bits = 16): Buffer {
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

export const v = (tag: string, value: string | number) => `<${tag} Value="${value}" />`;

/** Jeremy's reference prepped song, cut down to what the prep uses. */
export function referenceSet(refDir: string, clickDir = '/nowhere/Click and Guide Samples'): string {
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
				${v('Color', 13)}${v('TrackGroupId', -1)}
				<AutomationEnvelopes><Envelopes /></AutomationEnvelopes>
				<DeviceChain>
					<AudioOutputRouting>${v('Target', 'AudioOut/Main')}${v('UpperDisplayString', 'Main')}${v('LowerDisplayString', '')}</AudioOutputRouting>
					<Mixer><Speaker>${v('Manual', 'true')}<AutomationTarget Id="40"><LockEnvelope Value="0" /></AutomationTarget></Speaker>
					<Volume>${v('Manual', 1)}<AutomationTarget Id="41"><LockEnvelope Value="0" /></AutomationTarget></Volume></Mixer>
					<MainSequencer><ClipSlotList><ClipSlot Id="0" /><ClipSlot Id="1" /></ClipSlotList><Sample><ArrangerAutomation><Events>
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
						${v('IsWarped', 'true')}${v('PitchCoarse', 0)}${v('SampleVolume', 1)}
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
		<Scenes><Scene Id="0" /><Scene Id="1" /></Scenes>
	</LiveSet>
</Ableton>
`;
}

export interface Song {
  tempo: Array<[number, number]>; // MultiTracks' tempo events (the first at -63072000)
  meter: Array<[number, number]>; // time signature events: [time, Live's value (201 = 4/4, 5 + 3*99 = 6/8)]
  warped: boolean;
  secs: number; // the stems' length
  locators: Array<[number, string]>;
  stems: string[];
}

/** MultiTracks' own MultiTrack.als for a song (Live 8 format: automation inside the parameter). */
export function multiTrackSet(s: Song): string {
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
export async function drive(songs: Record<string, Song>) {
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

export const stems = ['Guide', 'Drums', 'Bass 2', 'Keys 1', 'EG 1', 'BGVS', 'Synth Pad', 'Loop'];
export const slow44: Song = {
  tempo: [[-63072000, 72]], meter: [[-63072000, 201]], warped: false, secs: 20,
  locators: [[0, 'Intro'], [8, 'Verse 1'], [16, ''], [20, 'Ending']], stems,
};
export const songs: Record<string, Song> = {
  'Slow-Album-G-72.00bpm': slow44,
  'Fast-Album-A-128.00bpm': { ...slow44, tempo: [[-63072000, 128]], locators: [[0, 'Intro'], [12, 'Chorus'], [30, 'Ending']] },
  'Waltz-Album-D-70.00bpm': { ...slow44, tempo: [[-63072000, 70]], meter: [[-63072000, 5 + 3 * 99]], locators: [[0, 'Intro'], [6, 'Verse']] },
  'Changes-Album-Bb-70.00bpm': { ...slow44, tempo: [[-63072000, 70], [8, 70], [8, 76], [16, 76], [16, 68]], locators: [[0, 'Intro'], [8, 'Chorus'], [16, 'Bridge']] },
  'Warped-Album-Ebm-90.00bpm': { ...slow44, tempo: [[-63072000, 90]], warped: true },
};

// ---- the comparison with the script ----------------------------------------------------------------

export const num = (s: string) => (/^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(s) ? Number(s) : NaN);
export function difference(a: XmlElement, b: XmlElement, where = ''): string | null {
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

export const hasPython = spawnSync('python3', ['-c', 'import xml.etree.ElementTree'], { stdio: 'ignore' }).status === 0;

/** A finished Sunday (for its song group track and click sounds), in "<root>/Sessions & Temps". */
export async function finishedSunday(root: string, name = 'Sunday 11 29 26') {
  const dir = path.join(root, 'Sessions & Temps', `${name} Project`);
  await mkdir(path.join(dir, 'Samples', 'Imported'), { recursive: true });
  await writeFile(path.join(dir, 'Samples', 'Imported', 'accent.wav'), wav(0.1));
  const file = path.join(dir, `${name}.als`);
  await writeFile(file, gzipSync(`<?xml version="1.0" encoding="UTF-8"?>
<Ableton MajorVersion="5" Creator="Ableton Live 12.4.16">
	<LiveSet>
		<Tracks>
			<GroupTrack Id="20">
				<Name>${v('EffectiveName', 'Old Song')}${v('UserName', 'Old Song')}</Name>
				${v('Color', 3)}${v('TrackUnfolded', 'true')}${v('TrackGroupId', -1)}
				<DeviceChain><Mixer><Volume>${v('Manual', 1)}<AutomationTarget Id="70"><LockEnvelope Value="0" /></AutomationTarget></Volume></Mixer>
				<MainSequencer><ClipSlotList><ClipSlot Id="0" /></ClipSlotList></MainSequencer></DeviceChain>
			</GroupTrack>
		</Tracks>
	</LiveSet>
</Ableton>
`));
  return file;
}

/**
 * A saved set as Live has it with `n` return tracks: every other track has `n` send knobs (the made-up sets
 * have no Sends at all), and the first stem's last send is automated when `automate`.
 */
export function withReturns(xml: string, n: number, automate = false): string {
  let id = 900000;
  const target = () => `<AutomationTarget Id="${id++}"><LockEnvelope Value="0" /></AutomationTarget>`;
  const sends = () => `<Sends>${Array.from({ length: n }, (_, i) => `<TrackSendHolder Id="${i}"><Send>${v('Manual', '0.0003162277571')}${target()}</Send>${v('EnabledByUser', 'true')}</TrackSendHolder>`).join('')}</Sends>`;
  const root = parseXml(xml);
  const tracks = find(root, 'LiveSet/Tracks')!;
  for (const t of tracks.children) {
    const mixer = find(t, 'DeviceChain/Mixer');
    if (!mixer) {
      const chain = find(t, 'DeviceChain') ?? t.children[t.children.push(parseXml('<DeviceChain />')) - 1];
      chain.children.push(parseXml(`<Mixer>${sends()}</Mixer>`));
    } else mixer.children.push(parseXml(sends()));
  }
  if (automate) {
    const stem = tracks.children.find((t) => t.tag === 'AudioTrack' && value(t, 'Name/EffectiveName') !== 'Guide')!;
    const list = find(stem, 'AutomationEnvelopes/Envelopes')!;
    list.children.push(parseXml(`<AutomationEnvelope Id="0"><EnvelopeTarget>${v('PointeeId', [...iter(stem, 'TrackSendHolder')].flatMap((h) => [...iter(h, 'AutomationTarget')]).at(-1)!.attrs[0][1])}</EnvelopeTarget><Automation><Events><FloatEvent Id="0" Time="-63072000" Value="1" /></Events></Automation></AutomationEnvelope>`));
  }
  for (let i = 0; i < n; i++) tracks.children.push(parseXml(`<ReturnTrack Id="${800 + i}"><Name>${v('EffectiveName', `Return ${i}`)}</Name><DeviceChain><Mixer>${sends()}</Mixer></DeviceChain></ReturnTrack>`));
  return serializeXml(root);
}

/** What Live needs to open a set: as many send knobs on every track as there are return tracks. */
export function sendCounts(xml: string): { returns: number; sends: number[] } {
  const tracks = find(parseXml(xml), 'LiveSet/Tracks')!.children;
  return { returns: tracks.filter((t) => t.tag === 'ReturnTrack').length, sends: [...new Set(tracks.map((t) => find(t, 'DeviceChain/Mixer/Sends')?.children.length ?? 0))] };
}

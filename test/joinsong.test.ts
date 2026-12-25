// Join at the first song's Ending, and back (src/joinsong.ts): the next song starts where the Ending
// starts, the first song's stems ring on under it, and separating puts the Ending back as it was.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync, gzipSync } from 'node:zlib';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { changeXml, parse, type SongSpan } from '../src/relayout.ts';
import { readArrangement, separateXml } from '../src/alsedit.ts';
import { unjoinXml } from '../src/joinsong.ts';
import { separateOpenSet, type OpenSet } from '../src/arrange.ts';

let id = 0;
const clip = (start: number, end: number, name: string, from = 0) => `
							<MidiClip Id="${id++}" Time="${start}">
								<CurrentStart Value="${start}" />
								<CurrentEnd Value="${end}" />
								<Loop>
									<LoopStart Value="${from}" />
									<LoopEnd Value="${from + end - start}" />
									<StartRelative Value="0" />
									<LoopOn Value="false" />
								</Loop>
								<Name Value="${name}" />
							</MidiClip>`;
const track = (name: string, clips: string) => `
		<MidiTrack Id="0">
			<Name>
				<EffectiveName Value="${name}" />
			</Name>
			<DeviceChain>
				<MainSequencer>
					<ClipTimeable>
						<ArrangerAutomation>
							<Events>${clips}
							</Events>
						</ArrangerAutomation>
					</ClipTimeable>
				</MainSequencer>
			</DeviceChain>
		</MidiTrack>`;
const loc = (time: number, name: string, i: number) => `
				<Locator Id="${i}">
					<Time Value="${time}" />
					<Name Value="${name}" />
				</Locator>`;

/**
 * First: 0-100, its Ending 92-100 with a slower tempo in it, one click clip all through, Guide, a note at 96,
 * stems ringing to 104. STOP 104, 8 beats, Second from 112 (its Guide a hair early), STOP 200. Third 212-300.
 */
function set(ending = 'Ending'): string {
  id = 0;
  const tempo = [[-63072000, 120], [92, 120], [92, 110], [96, 110], [96, 100], [112, 100], [112, 70], [212, 70], [212, 90]];
  return `<?xml version="1.0" encoding="UTF-8"?>
<Ableton>
	<LiveSet>
		<Tracks>${track('Sections', clip(0, 92, 'Verse') + clip(92, 100, ending) + clip(112, 200, 'Verse') + clip(212, 300, 'Verse'))}${
  track('Click Foundations', clip(0, 100, 'c1') + clip(112, 200, 'c2') + clip(212, 300, 'c3'))}${
  track('Guide', clip(0, 90, 'g1') + clip(94, 99, 'g1b') + clip(111.99996, 200, 'g2') + clip(212, 300, 'g3'))}${
  track('Keys', clip(0, 104, 'k1'))}${track('Keys', clip(112, 200, 'k2'))}${track('Keys', clip(212, 300, 'k3'))}
		</Tracks>
		<MainTrack>
			<AutomationEnvelopes>
				<Envelopes>
					<AutomationEnvelope Id="0">
						<EnvelopeTarget>
							<PointeeId Value="8" />
						</EnvelopeTarget>
						<Automation>
							<Events>${tempo.map(([t, v], i) => `
								<FloatEvent Id="${i}" Time="${t}" Value="${v}" />`).join('')}
							</Events>
						</Automation>
					</AutomationEnvelope>
				</Envelopes>
			</AutomationEnvelopes>
		</MainTrack>
		<Transport>
			<LoopStart Value="0" />
			<CurrentTime Value="0" />
		</Transport>
		<Locators>
			<Locators>${[[0, 'First (G)'], [96, 'watch the drummer'], [104, 'STOP'], [112, 'Second (A)'], [200, 'STOP'], [212, 'Third (D)'], [300, 'STOP']].map(([t, n], i) => loc(t as number, n as string, i)).join('')}
			</Locators>
		</Locators>
	</LiveSet>
</Ableton>
`;
}
const songs: SongSpan[] = [
  { name: 'First', start: 0, end: 104, stopAtEnd: true },
  { name: 'Second', start: 112, end: 200, stopAtEnd: true },
  { name: 'Third', start: 212, end: 300, stopAtEnd: true },
];
const clips = (xml: string, trackName: string) => parse(xml).clips.filter((c) => c.trackName === trackName)
  .map((c) => `${/<Name Value="([^"]*)"/.exec(xml.slice(c.from, c.to))![1]} ${c.start!.value}-${c.end!.value}`);
const locs = (xml: string) => readArrangement(xml).locators.map((l) => `${l.time} ${l.name}`);
const tempo = (xml: string, t: number) => {
  const ev = parse(xml).envelopes[0].events;
  const b = [...ev].reverse().find((e) => e.time <= t)!;
  const n = ev.find((e) => e.time > t);
  return n ? b.value + ((n.value - b.value) * (t - b.time)) / (n.time - b.time) : b.value;
};
const tempos = (xml: string) => Array.from({ length: 320 }, (_, i) => tempo(xml, i + 0.5));
/** Everything about the clips but how they're numbered. */
const contents = (xml: string) => parse(xml).clips.map((c) => `${c.list} ${xml.slice(c.from, c.to).replace(/ Id="\d+"/, '').replace(/\s+/g, ' ')}`).sort();

test('Join: the next song starts where the first one\'s Ending starts, its stems ringing on underneath', () => {
  const { xml, report } = changeXml(set(), songs, { do: 'join', song: 1 });
  assert.deepEqual(report.starts.map((s) => s.to), [0, 92, 192]);
  assert.deepEqual(report.joined, { cut: 92, stop: 104, next: 112 });
  assert.deepEqual(clips(xml, 'Sections'), ['Verse 0-92', 'Verse 92-180', 'Verse 192-280'], "the Ending's name gives way");
  assert.deepEqual(clips(xml, 'Click Foundations'), ['c1 0-92', 'c2 92-180', 'c3 192-280'], 'one click at a time');
  assert.match(xml, /<LoopEnd Value="92" \/>/, 'the click is cut as Live cuts a clip');
  assert.deepEqual(clips(xml, 'Guide'), ['g1 0-90', 'g2 91.99996-180', 'g3 192-280'], "a Guide clip a hair before its song goes with that song");
  assert.deepEqual(clips(xml, 'Keys'), ['k1 0-104', 'k2 92-180', 'k3 192-280'], "the first song's stems are never cut");
  assert.deepEqual(locs(xml), ['0 First (G)', '92 Second (A)', '180 STOP', '192 Third (D)', '280 STOP']);
  assert.deepEqual([tempo(xml, 50), tempo(xml, 93), tempo(xml, 150), tempo(xml, 250)], [120, 70, 70, 90]);
});

test('an Ending named on a locator counts too; without one, the next song starts where the music ends', () => {
  const named = set('Outro').replace('watch the drummer', 'Ending');
  assert.equal(changeXml(named, songs, { do: 'join', song: 1 }).report.starts[1].to, 96);
  const none = changeXml(set('Outro'), songs, { do: 'join', song: 1 }).report;
  assert.equal(none.starts[1].to, 100);
  assert.equal(none.joined, undefined);
  assert.equal(none.clipsRemoved, 0);
});

test('separating them again puts the Ending back exactly: section, click, guide, tempo, marker, and where the songs were; as often as you like', () => {
  const before = set();
  let xml = before;
  for (let i = 0; i < 3; i++) {
    const joined = changeXml(xml, songs, { do: 'join', song: 1 });
    xml = unjoinXml(joined.xml, 92, xml, joined.report.joined!).xml;
    assert.deepEqual(contents(xml), contents(before), `clips, time ${i + 1}`);
    assert.deepEqual(locs(xml), locs(before));
    assert.deepEqual(tempos(xml), tempos(before));
  }
  const ids = [...xml.matchAll(/<Locator Id="(\d+)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length);
});

test('separated after more changes: the Ending still lands right after the join, nothing on top of anything', () => {
  const joined = changeXml(set(), songs, { do: 'join', song: 1 });
  // Third made a bar later since, and the first song's cut click made louder in Live.
  const now: SongSpan[] = [{ name: 'First', start: 0, end: 92, stopAtEnd: false }, { name: 'Second', start: 92, end: 180, stopAtEnd: true }, { name: 'Third', start: 192, end: 280, stopAtEnd: true }];
  const later = changeXml(joined.xml, now, { do: 'gap', song: 2, beats: 4 }).xml.replace('<Name Value="c1" />', '<Name Value="c1 louder" />');
  const { xml } = unjoinXml(later, 92, set(), joined.report.joined!);
  assert.deepEqual(clips(xml, 'Click Foundations'), ['c1 louder 0-92', 'c1 92-100', 'c2 112-200', 'c3 216-304'], 'the changed clip is left alone; the rest of the click follows it');
  assert.deepEqual(clips(xml, 'Sections').slice(0, 3), ['Verse 0-92', 'Ending 92-100', 'Verse 112-200']);
  assert.deepEqual(locs(xml).slice(0, 4), ['0 First (G)', '96 watch the drummer', '104 STOP', '112 Second (A)']);
});

test('Separate moves a Guide clip that starts a hair before its song along with it', () => {
  const touching = set().replace(/\s*<Locator Id="2">[\s\S]*?<\/Locator>/, ''); // First runs into Second, no STOP
  const { xml, report } = separateXml(touching, { at: 112 });
  assert.equal(report.shift, 8);
  assert.ok(clips(xml, 'Guide').includes('g2 119.99996-208'), clips(xml, 'Guide').join());
});

test('the saved set open in Live is separated with its Ending from the backup; without the backup nothing is changed', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ablecon-join-'));
  const file = path.join(dir, 'Sunday.als');
  const backup = path.join(dir, 'before.als');
  const joined = changeXml(set(), songs, { do: 'join', song: 1 });
  await writeFile(file, gzipSync(joined.xml));
  await writeFile(backup, gzipSync(set()));
  const a = readArrangement(joined.xml);
  const open: OpenSet = {
    cues: a.locators,
    tracks: [{ index: 0, name: 'all', clips: a.clips.map((c, index) => ({ index, name: '', start: c.start, end: c.end, pitch: c.pitch })) }],
  } as unknown as OpenSet;
  const opts = { files: async () => [file], open: async () => {}, joined: { ...joined.report.joined!, backup } };
  await rm(backup);
  const was = await readFile(file);
  await assert.rejects(separateOpenSet(open, 92, opts), /Ending can't be put back/);
  assert.deepEqual(await readFile(file), was);
  await writeFile(backup, gzipSync(set()));
  await separateOpenSet(open, 92, opts);
  assert.deepEqual(contents(gunzipSync(await readFile(file)).toString('utf8')), contents(set()));
});

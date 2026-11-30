// Separating two songs by editing the saved Live set (src/alsedit.ts), on a small set laid out like
// Jeremy's: songs in groups, a Sections track, click and guide, tempo automation on the main track.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync, gzipSync } from 'node:zlib';
import { separateAls, separateXml } from '../src/alsedit.ts';

const clip = (kind: 'AudioClip' | 'MidiClip', id: number, start: number, end: number, name: string, extra = '') => `
								<${kind} Id="${id}" Time="${start}">
									<LomId Value="0" />
									<CurrentStart Value="${start}" />
									<CurrentEnd Value="${end}" />
									<Name Value="${name}" />
									<Envelopes>
										<Envelopes>
											<ClipEnvelope Id="0">
												<Automation>
													<Events>
														<FloatEvent Id="0" Time="2" Value="0.5" />
													</Events>
												</Automation>
											</ClipEnvelope>
										</Envelopes>
									</Envelopes>${extra}
								</${kind}>`;

const audioTrack = (id: number, name: string, group: number, clips: string, automation = '') => `
		<AudioTrack Id="${id}">
			<Name>
				<EffectiveName Value="${name}" />
			</Name>
			<TrackGroupId Value="${group}" />
			<AutomationEnvelopes>
				<Envelopes>${automation}</Envelopes>
			</AutomationEnvelopes>
			<DeviceChain>
				<MainSequencer>
					<ClipSlotList>
						<ClipSlot Id="0">
							<ClipSlot>
								<Value>${clip('AudioClip', 9, 1400, 1500, 'session clip')}
								</Value>
							</ClipSlot>
						</ClipSlot>
					</ClipSlotList>
					<Sample>
						<ArrangerAutomation>
							<Events>${clips}
							</Events>
						</ArrangerAutomation>
					</Sample>
				</MainSequencer>
			</DeviceChain>
		</AudioTrack>`;

const locator = (id: number, time: number, name: string) => `
				<Locator Id="${id}">
					<LomId Value="0" />
					<Time Value="${time}" />
					<Name Value="${name}" />
					<Annotation Value="" />
					<IsSongStart Value="false" />
				</Locator>`;

const envelope = (id: number, pointee: number, events: Array<[number, number]>, kind = 'FloatEvent') => `
					<AutomationEnvelope Id="${id}">
						<EnvelopeTarget>
							<PointeeId Value="${pointee}" />
						</EnvelopeTarget>
						<Automation>
							<Events>${events.map(([t, v], i) => `
								<${kind} Id="${i}" Time="${t}" Value="${v}" />`).join('')}
							</Events>
						</Automation>
					</AutomationEnvelope>`;

/**
 * Songs: First 0–100 (STOP), Second 112–200 running straight into Third 200–300 (STOP).
 * Second's stems end at 206, past Third's start. Tempo steps at each song (Third's 2 beats early),
 * and a ramp on a fader across 200.
 */
function set(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Ableton MajorVersion="5" Creator="Ableton Live 12.4.16">
	<LiveSet>
		<Tracks>${audioTrack(1, 'Sections', -1, [
    clip('AudioClip', 0, 0, 100, 'Verse'), clip('AudioClip', 1, 112, 196, 'Chorus'), clip('AudioClip', 2, 196, 200, 'Ending'),
    clip('AudioClip', 3, 200, 208, 'Count Off'), clip('AudioClip', 4, 208, 300, 'Intro'),
  ].join(''))}${audioTrack(2, 'Click', -1, [clip('AudioClip', 0, 0, 100, 'click 1'), clip('AudioClip', 1, 112, 200, 'click 2'), clip('AudioClip', 2, 200, 300, 'click 3')].join(''))}${audioTrack(3, 'Keys', 20, [
    clip('AudioClip', 0, 112, 206, 'Second keys'),
  ].join(''), envelope(0, 55, [[-63072000, 0.85], [190, 0.85], [210, 0.5]]))}${audioTrack(4, 'Keys', 30, clip('AudioClip', 0, 200, 300, 'Third keys'))}
		</Tracks>
		<MainTrack>
			<AutomationEnvelopes>
				<Envelopes>${envelope(0, 10, [[-63072000, 201]], 'EnumEvent')}${envelope(1, 8, [[-63072000, 120], [112, 120], [112, 70], [198, 70], [198, 74], [280, 74], [280, 60]])}
				</Envelopes>
			</AutomationEnvelopes>
		</MainTrack>
		<Transport>
			<LoopStart Value="0" />
			<LoopLength Value="300" />
			<CurrentTime Value="250" />
		</Transport>
		<GroovePool>
			<Grooves>
				<Groove Id="0">
					<Clip>
						<Value>${clip('MidiClip', 0, 200, 216, 'groove')}
						</Value>
					</Clip>
				</Groove>
			</Grooves>
		</GroovePool>
		<Locators>
			<Locators>${locator(0, 0, 'First (G)')}${locator(1, 100, 'STOP')}${locator(2, 112, 'Second (A)')}${locator(3, 200, 'Third (D)')}${locator(4, 300, 'STOP')}
			</Locators>
		</Locators>
	</LiveSet>
</Ableton>
`;
}

const num = (xml: string, re: RegExp) => [...xml.matchAll(re)].map((m) => Number(m[1]));
const clipStarts = (xml: string, name: string) => {
  const m = new RegExp(`<AudioClip Id="\\d+" Time="([^"]+)">\\s*<LomId Value="0" />\\s*<CurrentStart Value="([^"]+)" />\\s*<CurrentEnd Value="([^"]+)" />\\s*<Name Value="${name}" />`).exec(xml);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};
const locators = (xml: string) => [...xml.matchAll(/<Locator Id="(\d+)">\s*<LomId Value="0" \/>\s*<Time Value="([^"]+)" \/>\s*<Name Value="([^"]*)" \/>/g)].map((m) => `${m[2]} ${m[3]}`);

test('separating moves the second song and everything after it, with a STOP after the first one\'s stems', () => {
  const { xml, report } = separateXml(set(), { at: 200 });
  assert.equal(report.stopAt, 206, "after Second's longest stem");
  assert.equal(report.shift, 16, '6 beats of tail + 8 of gap = 14, in whole bars: 16');
  assert.deepEqual(locators(xml), ['0 First (G)', '100 STOP', '112 Second (A)', '206 STOP', '216 Third (D)', '316 STOP'], 'in time order, STOP added');
  assert.deepEqual(clipStarts(xml, 'Count Off'), [216, 216, 224], 'Sections clips move');
  assert.deepEqual(clipStarts(xml, 'Intro'), [224, 224, 316]);
  assert.deepEqual(clipStarts(xml, 'click 3'), [216, 216, 316], 'click moves');
  assert.deepEqual(clipStarts(xml, 'Third keys'), [216, 216, 316], 'stems move');
  assert.deepEqual(clipStarts(xml, 'Ending'), [196, 196, 200], "the first song's own sections stay");
  assert.deepEqual(clipStarts(xml, 'click 2'), [112, 112, 200]);
  assert.deepEqual(clipStarts(xml, 'Second keys'), [112, 112, 206], 'its stems (tails) stay');
  assert.deepEqual(report.tails, [{ track: 'Keys', end: 206 }]);
  assert.equal(report.clips, 4);
});

test('the tempo moves with the songs; a change just before the split stays where it is', () => {
  const { xml } = separateXml(set(), { at: 200 });
  const tempo = /<PointeeId Value="8" \/>[\s\S]*?<\/Events>/.exec(xml)![0];
  assert.deepEqual([...tempo.matchAll(/Time="([^"]+)" Value="([^"]+)"/g)].map((m) => `${m[1]}:${m[2]}`),
    ['-63072000:120', '112:120', '112:70', '198:70', '198:74', '296:74', '296:60'],
    'Third\'s change at 280 is now at 296; the step to 74 at 198 (before the split) stays');
  const sig = /<PointeeId Value="10" \/>[\s\S]*?<\/Events>/.exec(xml)![0];
  assert.match(sig, /EnumEvent Id="0" Time="-63072000" Value="201"/, 'the set\'s start untouched');
});

test('a ramp across the split keeps its value over the gap; clip envelopes, Session clips and grooves stay', () => {
  const { xml, report } = separateXml(set(), { at: 200 });
  const fader = /<PointeeId Value="55" \/>[\s\S]*?<\/Events>/.exec(xml)![0];
  assert.deepEqual([...fader.matchAll(/Id="(\d+)" Time="([^"]+)" Value="([^"]+)"/g)].map((m) => `${m[2]}:${m[3]}`),
    ['-63072000:0.85', '190:0.85', '200:0.675', '216:0.675', '226:0.5'], 'halfway down at the split, held over the gap');
  assert.equal(report.heldPoints, 2);
  assert.deepEqual(num(xml, /ClipEnvelope Id="0">\s*<Automation>\s*<Events>\s*<FloatEvent Id="0" Time="([^"]+)"/g).every((t) => t === 2), true, 'clip envelopes are inside their clip');
  assert.match(xml, /Time="1400">\s*<LomId Value="0" \/>\s*<CurrentStart Value="1400" \/>/, 'Session clips are not in the arrangement');
  assert.match(xml, /<MidiClip Id="0" Time="200">/, 'the groove pool is not in the arrangement');
  assert.match(xml, /<CurrentTime Value="266" \/>/, 'the playhead after the split moves too');
  assert.match(xml, /<LoopStart Value="0" \/>/);
});

test('nothing else in the file changes, and the .als stays a gzipped set', () => {
  const before = set();
  const { xml } = separateXml(before, { at: 200 });
  const shape = (s: string) => s.replace(/(Time|Value)="[-0-9.eE+]+"/g, '$1="N"').replace(/\n\s*<FloatEvent Id="\d+" Time="N" Value="N" \/>/g, '');
  const added = shape(xml).replace(/\n\s*<Locator Id="5">[\s\S]*?<\/Locator>/, '');
  assert.equal(added, shape(before), 'only numbers, the held points and the STOP locator differ');
  const { als } = separateAls(gzipSync(Buffer.from(before)), { at: 200 });
  assert.equal(gunzipSync(als).toString('utf8'), xml);
});

test('the gap and bar length can be chosen; a song with no tail splits right at its start', () => {
  const { report } = separateXml(set(), { at: 200, gapBeats: 2, barBeats: 3 });
  assert.equal(report.shift, 9, '6 + 2 = 8, in bars of 3: 9');
  const noTail = set().replace('<CurrentEnd Value="206" />', '<CurrentEnd Value="200" />');
  const r = separateXml(noTail, { at: 200 }).report;
  assert.deepEqual([r.stopAt, r.shift], [200, 8]);
});

test('refuses to split where there is no song, or where there is already a STOP', () => {
  assert.throws(() => separateXml(set(), { at: 150 }), /no locator at beat 150/);
  const once = separateXml(set(), { at: 200 }).xml;
  assert.throws(() => separateXml(once, { at: 216 }), /already has a STOP before it/);
  assert.throws(() => separateXml(set(), { at: 112 }), /already has a STOP before it/, 'Second already stops after First');
});

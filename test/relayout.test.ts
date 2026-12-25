// Session Builder's Join, Move, Remove and gap changes (src/relayout.ts), on a small set laid out like
// Jeremy's: a group of stems per song, Sections, click and guide shared, the tempo stepping at each song.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync, gzipSync } from 'node:zlib';
import { changeAls, changeXml, musicEnds, planChange, type SongSpan } from '../src/relayout.ts';
import { readArrangement, separateXml } from '../src/alsedit.ts';
import { parseXml } from '../src/xmltree.ts';

const clip = (start: number, end: number, name: string) => `
							<AudioClip Id="0" Time="${start}">
								<CurrentStart Value="${start}" />
								<CurrentEnd Value="${end}" />
								<Name Value="${name}" />
							</AudioClip>`;
const track = (name: string, clips: string, automation = '') => `
		<AudioTrack Id="0">
			<Name>
				<EffectiveName Value="${name}" />
			</Name>
			<AutomationEnvelopes>
				<Envelopes>${automation}
				</Envelopes>
			</AutomationEnvelopes>
			<DeviceChain>
				<MainSequencer>
					<ClipSlotList>
						<ClipSlot Id="0">
							<ClipSlot>
								<Value>${clip(5000, 5100, 'session')}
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
const env = (pointee: number, events: Array<[number, number]>, kind = 'FloatEvent') => `
					<AutomationEnvelope Id="0">
						<EnvelopeTarget>
							<PointeeId Value="${pointee}" />
						</EnvelopeTarget>
						<Automation>
							<Events>${events.map(([t, v], i) => `
								<${kind} Id="${i}" Time="${t}" Value="${v}" />`).join('')}
							</Events>
						</Automation>
					</AutomationEnvelope>`;
const loc = (time: number, name: string) => `
				<Locator Id="0">
					<Time Value="${time}" />
					<Name Value="${name}" />
				</Locator>`;

/**
 * A (0–100, STOP, 12 beats of gap), B (112–196 music, stems to 204, STOP at 204, gap to 216),
 * C (216–300) running straight into D (300–400, STOP). Tempo: A 120, B 70, C 80 (2 beats early), D 90.
 */
function set(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Ableton>
	<LiveSet>
		<Tracks>${track('Sections', clip(0, 100, 'A') + clip(112, 196, 'B') + clip(216, 300, 'C') + clip(300, 400, 'D'))}${track('Click', clip(0, 100, 'cA') + clip(112, 196, 'cB') + clip(216, 300, 'cC') + clip(300, 400, 'cD'))}${track('Keys', clip(0, 100, 'kA'))}${track('Keys', clip(112, 204, 'kB'), env(55, [[-63072000, 0.85], [150, 0.85], [180, 0.5]]))}${track('Keys', clip(216, 310, 'kC'))}${track('Keys', clip(300, 400, 'kD'))}
		</Tracks>
		<MainTrack>
			<AutomationEnvelopes>
				<Envelopes>${env(10, [[-63072000, 201]], 'EnumEvent')}${env(8, [[-63072000, 120], [112, 120], [112, 70], [214, 70], [214, 80], [300, 80], [300, 90]])}
				</Envelopes>
			</AutomationEnvelopes>
		</MainTrack>
		<Transport>
			<LoopStart Value="0" />
			<CurrentTime Value="320" />
		</Transport>
		<Locators>
			<Locators>${loc(0, 'A (G)')}${loc(100, 'STOP')}${loc(112, 'B (A)')}${loc(150, 'Bridge')}${loc(204, 'STOP')}${loc(216, 'C (D)')}${loc(300, 'D (E)')}${loc(400, 'STOP')}
			</Locators>
		</Locators>
	</LiveSet>
</Ableton>
`;
}

const songs: SongSpan[] = [
  { name: 'A', start: 0, end: 100, stopAtEnd: true },
  { name: 'B', start: 112, end: 204, stopAtEnd: true },
  { name: 'C', start: 216, end: 300, stopAtEnd: false },
  { name: 'D', start: 300, end: 400, stopAtEnd: true },
];

const clips = (xml: string) => Object.fromEntries([...xml.matchAll(/<AudioClip Id="0" Time="([^"]+)">\s*<CurrentStart Value="([^"]+)" \/>\s*<CurrentEnd Value="([^"]+)" \/>\s*<Name Value="([^"]+)" \/>/g)]
  .filter((m) => m[4] !== 'session').map((m) => [m[4], `${m[2]}-${m[3]}`]));
const locs = (xml: string) => readArrangement(xml).locators.map((l) => `${l.time} ${l.name}`);
/** The tempo at a beat (steps), from the main track's tempo lane. */
const tempo = (xml: string) => {
  const lane = /<PointeeId Value="8" \/>[\s\S]*?<\/Events>/.exec(xml)![0];
  const ev = [...lane.matchAll(/Time="([^"]+)" Value="([^"]+)"/g)].map((m) => [Number(m[1]), Number(m[2])]);
  return (t: number) => ev.filter(([et]) => et <= t + 1e-9).at(-1)![1];
};

test("where a song's music ends: when its Sections, click and guide have all finished, never past its STOP", () => {
  // Always On Time on Jeremy's set: its click runs on well past its Sections.
  const longClick = set().replace(clip(300, 400, 'cD'), clip(300, 350, 'cD') + clip(350, 400, 'cD2')).replace(clip(300, 400, 'D'), clip(300, 330, 'D'));
  assert.deepEqual(musicEnds(longClick, songs), [100, 196, 300, 400], "D's music ends with its click, not its Sections");
  assert.deepEqual(musicEnds(set(), songs), [100, 196, 300, 400]);
  assert.deepEqual(musicEnds(set().replace(/<EffectiveName Value="Sections" \/>/, '<EffectiveName Value="Markers" />'), songs), [100, 196, 300, 400], 'by the click');
  assert.deepEqual(musicEnds(set(), songs, 'Markers'), [100, 196, 300, 400]);
});

test('Join: the STOP goes and the next song starts where the music ends; the tempo comes along', () => {
  const { xml, report } = changeXml(set(), songs, { do: 'join', song: 1 });
  assert.deepEqual(report.starts.map((s) => s.to), [0, 100, 204, 288], 'B at A\'s music end (100), the rest 12 earlier');
  assert.deepEqual(report.locatorsRemoved, ['STOP']);
  assert.deepEqual(locs(xml), ['0 A (G)', '100 B (A)', '138 Bridge', '192 STOP', '204 C (D)', '288 D (E)', '388 STOP']);
  assert.deepEqual(clips(xml), {
    A: '0-100', B: '100-184', C: '204-288', D: '288-388', cA: '0-100', cB: '100-184', cC: '204-288', cD: '288-388',
    kA: '0-100', kB: '100-192', kC: '204-298', kD: '288-388',
  });
  const t = tempo(xml);
  assert.deepEqual([t(50), t(150), t(201), t(203), t(250), t(300)], [120, 70, 70, 80, 80, 90],
    "each song keeps its tempo; C's step 2 beats before it came along with B (now at 202)");
  assert.equal(report.clipsRemoved, 0);
});

test('Move: two songs that stand alone change places, everything inside each coming along', () => {
  const { xml, report } = changeXml(set(), songs, { do: 'move', song: 0, by: 1 });
  // B (to its STOP 92 beats) first, then the 12-beat gap, then A (100 beats) on a whole bar, then C.
  assert.deepEqual(report.starts.map((s) => s.to), [104, 0, 216, 300], 'A rounded up to a whole bar (104)');
  assert.deepEqual(clips(xml).A, '104-204');
  assert.deepEqual(clips(xml).kB, '0-92');
  assert.deepEqual(locs(xml), ['0 B (A)', '38 Bridge', '92 STOP', '104 A (G)', '204 STOP', '216 C (D)', '300 D (E)', '400 STOP']);
  const t = tempo(xml);
  assert.deepEqual([t(10), t(91), t(150), t(215), t(217), t(250), t(350)], [70, 70, 120, 120, 80, 80, 90],
    "B plays at 70, A at 120, C at 80 from its start (its early step, in the gap after B, went with B)");
  const fader = /<PointeeId Value="55" \/>[\s\S]*?<\/Events>/.exec(xml)![0];
  assert.match(fader, /Time="38" Value="0.85"[\s\S]*Time="68" Value="0.5"/, "B's fader move came along with B");
});

test('Move and Remove refuse songs that run into another, with what to do', () => {
  assert.throws(() => changeXml(set(), songs, { do: 'move', song: 3, by: -1 }), /"C" runs straight into "D": separate them first/);
  assert.throws(() => changeXml(set(), songs, { do: 'move', song: 1, by: 1 }), /"C" runs straight into "D": separate them first/);
  assert.throws(() => changeXml(set(), songs, { do: 'remove', song: 2 }), /"C" runs straight into "D": separate them first/);
  assert.throws(() => changeXml(set(), songs, { do: 'move', song: 0, by: -1 }), /"A" is already the first song/);
  assert.throws(() => changeXml(set(), songs, { do: 'join', song: 3 }), /"C" already runs straight into "D"/);
  assert.throws(() => changeXml(set(), songs, { do: 'gap', song: 3, beats: 4 }), /there's no gap/);
});

test('Remove: the song, its clips, locators and tempo go, and the rest close up', () => {
  const { xml, report } = changeXml(set(), songs, { do: 'remove', song: 1 });
  assert.deepEqual(report.starts.map((s) => s.to), [0, null, 112, 196]);
  assert.equal(report.clipsRemoved, 3);
  assert.equal(clips(xml).B, undefined);
  assert.equal(clips(xml).kB, undefined);
  assert.deepEqual(locs(xml), ['0 A (G)', '100 STOP', '112 C (D)', '196 D (E)', '296 STOP']);
  assert.doesNotMatch(xml, /PointeeId Value="55" \/>[\s\S]*?Time="150"/, "B's fader points went with it");
  const t = tempo(xml);
  assert.deepEqual([t(50), t(105), t(113), t(150), t(250)], [120, 120, 80, 80, 90], "C plays at 80 from its start; B's tempo went with B");
  assert.match(xml, /<CurrentTime Value="216" \/>/, 'the playhead stays in its song (D)');
  assert.match(xml, /Time="5000">/, 'Session clips untouched');
});

test('Gap: the silence before a song grows or shrinks by a bar, never below nothing', () => {
  const longer = changeXml(set(), songs, { do: 'gap', song: 1, beats: 4 });
  assert.deepEqual(longer.report.starts.map((s) => s.to), [0, 116, 220, 304]);
  assert.deepEqual(locs(longer.xml).slice(0, 3), ['0 A (G)', '100 STOP', '116 B (A)']);
  const t = tempo(longer.xml);
  assert.deepEqual([t(105), t(117), t(219), t(305)], [120, 70, 80, 90]);
  const none = changeXml(set(), songs, { do: 'gap', song: 1, beats: -40 });
  assert.equal(none.report.starts[1].to, 100, 'straight after the STOP');
});

/** A set like Jeremy's before a Separate: B's music ends at 196 where C starts, B's stems ring on to 204. */
function joinedSet(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Ableton>
	<LiveSet>
		<Tracks>${track('Sections', clip(0, 100, 'A') + clip(112, 196, 'B') + clip(196, 280, 'C') + clip(280, 380, 'D'))}${track('Click', clip(0, 100, 'cA') + clip(112, 196, 'cB') + clip(196, 280, 'cC') + clip(280, 380, 'cD'))}${track('Keys', clip(112, 204, 'kB'))}${track('Keys', clip(196, 290, 'kC'))}${track('Keys', clip(280, 380, 'kD'))}
		</Tracks>
		<MainTrack>
			<AutomationEnvelopes>
				<Envelopes>${env(8, [[-63072000, 120], [112, 120], [112, 70], [194, 70], [194, 80], [280, 80], [280, 90]])}
				</Envelopes>
			</AutomationEnvelopes>
		</MainTrack>
		<Locators>
			<Locators>${loc(0, 'A (G)')}${loc(100, 'STOP')}${loc(112, 'B (A)')}${loc(196, 'C (D)')}${loc(280, 'D (E)')}${loc(380, 'STOP')}
			</Locators>
		</Locators>
	</LiveSet>
</Ableton>
`;
}

test('Separate then Join gives back the set as it was', () => {
  const before = joinedSet();
  const sep = separateXml(before, { at: 196 });
  assert.deepEqual([sep.report.stopAt, sep.report.shift], [204, 16]);
  const d = sep.report.shift;
  const seq: SongSpan[] = [
    { name: 'A', start: 0, end: 100, stopAtEnd: true },
    { name: 'B', start: 112, end: 204, stopAtEnd: true },
    { name: 'C', start: 196 + d, end: 280 + d, stopAtEnd: false },
    { name: 'D', start: 280 + d, end: 380 + d, stopAtEnd: true },
  ];
  const back = changeXml(sep.xml, seq, { do: 'join', song: 2 }).xml;
  assert.deepEqual(clips(back), clips(before));
  assert.deepEqual(locs(back), locs(before));
  const t0 = tempo(before);
  const t1 = tempo(back);
  for (let b = 0.5; b < 400; b += 1) assert.equal(t1(b), t0(b), `tempo at ${b}`);
});

test('nothing else in the file changes, and a .als stays a gzipped set', () => {
  const { xml } = changeXml(set(), songs, { do: 'gap', song: 1, beats: 4 });
  const shape = (s: string) => s.replace(/(Time|Value)="[-0-9.eE+]+"/g, '$1="N"').replace(/\n\s*<FloatEvent Id="\d+" Time="N" Value="N" \/>/g, '');
  assert.equal(shape(xml), shape(set()));
  const { als } = changeAls(gzipSync(Buffer.from(set())), songs, { do: 'gap', song: 1, beats: 4 });
  assert.equal(gunzipSync(als).toString('utf8'), xml);
});

test('two clips are never put on top of each other on one track', () => {
  // A click clip of B's that runs on past where D would land after the join.
  const clash = set().replace(clip(112, 196, 'cB'), clip(112, 230, 'cB'));
  assert.throws(() => changeXml(clash, songs, { do: 'join', song: 1 }), /two clips on top of each other on "Click"/);
  assert.equal(planChange(songs, { do: 'gap', song: 1, beats: 8 }, [100, 196, 300, 400])[1]!.start, 120);
});

test('after a Move, every track keeps its clips stored in time order (Live drops clips stored out of order)', () => {
  const { xml } = changeXml(set(), songs, { do: 'move', song: 0, by: 1 });
  for (const name of ['Sections', 'Click']) {
    const trackXml = new RegExp(`<EffectiveName Value="${name}" />[\\s\\S]*?</AudioTrack>`).exec(xml)![0];
    const arr = /<ArrangerAutomation>[\s\S]*?<\/ArrangerAutomation>/.exec(trackXml)![0];
    const starts = [...arr.matchAll(/<CurrentStart Value="([^"]+)" \/>/g)].map((m) => Number(m[1]));
    assert.deepEqual(starts, [...starts].sort((a, b) => a - b), `${name}: ${starts.join(', ')}`);
    assert.equal(starts.length, 4, `${name}: every clip is still there`);
  }
  assert.equal(readArrangement(xml).clips.length, readArrangement(set()).clips.length);
});

test('a set written several elements to a line (as Build Sundays writes it, before Live saves it) is changed just the same', () => {
  // Each clip was taken with its whole line, so on such a set the clips around it went along: the
  // changed set didn't read back.
  const compact = set().replace(/>\s+</g, '><');
  for (const change of [{ do: 'join', song: 1 }, { do: 'move', song: 0, by: 1 }, { do: 'remove', song: 0 }] as const) {
    const a = changeXml(set(), songs, change).xml;
    const b = changeXml(compact, songs, change).xml;
    assert.doesNotThrow(() => parseXml(b), `${change.do}: reads back`);
    assert.deepEqual(clips(b), clips(a), `${change.do}: the same clips`);
    assert.deepEqual(locs(b), locs(a), `${change.do}: the same locators`);
    const t0 = tempo(a);
    const t1 = tempo(b);
    for (let beat = 0; beat < 420; beat += 2) assert.equal(t1(beat), t0(beat), `${change.do}: tempo at ${beat}`);
  }
});

test('Join and a smaller gap: a song made shorter keeps its own tempo and faders to its new end', () => {
  // C's tempo steps in 2 beats before C, in the part that goes; B's stem fades out after its music ends.
  const faded = set().replace('<Time Value="150" />', '<Time Value="150" />').replace(/(<PointeeId Value="55" \/>[\s\S]*?<Events>)[\s\S]*?(<\/Events>)/, (_, a, b) => `${a}
								<FloatEvent Id="0" Time="-63072000" Value="1" />
								<FloatEvent Id="1" Time="198" Value="1" />
								<FloatEvent Id="2" Time="204" Value="0" />
							${b}`);
  const glide = (xml: string, pointee: number) => {
    const lane = new RegExp(`<PointeeId Value="${pointee}" />[\\s\\S]*?</Events>`).exec(xml)![0];
    const ev = [...lane.matchAll(/Time="([^"]+)" Value="([^"]+)"/g)].map((m) => [Number(m[1]), Number(m[2])]);
    return (t: number) => {
      const a = ev.filter(([x]) => x <= t).at(-1)!;
      const b = ev.find(([x]) => x > t) ?? a;
      return b[0] === a[0] ? a[1] : a[1] + ((b[1] - a[1]) * (t - a[0])) / (b[0] - a[0]);
    };
  };
  const joined = changeXml(faded, songs, { do: 'join', song: 2 }).xml; // C now at 196
  const t = glide(joined, 8);
  assert.deepEqual([t(120), t(160), t(195.9), t(197), t(270)], [70, 70, 70, 80, 80]);
  assert.deepEqual([glide(joined, 55)(120), glide(joined, 55)(195)], [1, 1], 'no slow fade through the whole song');
  const gap = glide(changeXml(faded, songs, { do: 'gap', song: 2, beats: -4 }).xml, 8);
  assert.deepEqual([gap(120), gap(200), gap(213)], [70, 70, 80]);
});

test('Move: a last song without a STOP is not moved up, where it would play into the next', () => {
  const open = songs.map((s, i) => (i === 3 ? { ...s, stopAtEnd: false } : i === 2 ? { ...s, stopAtEnd: true } : s));
  assert.throws(() => changeXml(set(), open, { do: 'move', song: 3, by: -1 }), /"D" is the last song and has no STOP after it/);
  assert.throws(() => changeXml(set(), open, { do: 'move', song: 2, by: 1 }), /"D" is the last song and has no STOP after it/);
});

test('Move: the last song, no longer last, keeps its own tempo all through (no glide to the next song\'s)', () => {
  // As Live plays it: between two points the value glides.
  const played = (xml: string, t: number) => {
    const lane = /<PointeeId Value="8" \/>[\s\S]*?<\/Events>/.exec(xml)![0];
    const ev = [...lane.matchAll(/Time="([^"]+)" Value="([^"]+)"/g)].map((m) => [Number(m[1]), Number(m[2])]);
    const i = ev.findLastIndex(([et]) => et <= t + 1e-9);
    const [a, b] = [ev[i], ev[i + 1]];
    return b ? a[1] + ((b[1] - a[1]) * (t - a[0])) / (b[0] - a[0]) : a[1];
  };
  // A, B, then only C, which stands alone at the end.
  const three = [songs[0], songs[1], { name: 'C', start: 216, end: 400, stopAtEnd: true }];
  const xml = set().replace('[300, 80], [300, 90]', '').replace(/\s*<FloatEvent Id="\d+" Time="300" Value="(?:80|90)" \/>/g, '');
  for (const change of [{ do: 'move', song: 2, by: -1 }, { do: 'move', song: 1, by: 1 }] as const) {
    const { xml: out, report } = changeXml(xml, three, change);
    const c = report.starts.find((s) => s.name === 'C')!.to!;
    const b = report.starts.find((s) => s.name === 'B')!.to!;
    assert.ok(c < b);
    assert.deepEqual([c, c + 92, b - 0.01].map((t) => Math.round(played(out, t) * 100) / 100), [80, 80, 80], 'C');
    assert.deepEqual([b, b + 50].map((t) => played(out, t)), [70, 70], 'B');
  }
});

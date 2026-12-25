// Session Builder's section changes (src/sectionedit.ts): take a section out, add another copy of one,
// put one back. On a small set laid out like Jeremy's: a song with Sections (MIDI, looped), a click (MIDI,
// not looped), a guide and a stem (warped audio), its tempo stepping in the Bridge, a Bridge locator,
// then a STOP and the next song. Clips are cut the way Live cut Jeremy's "Worthy … One Time Use".

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync, gzipSync } from 'node:zlib';
import { checkResult, piecesFor, sectionAls, sectionXml, type SectionEdit } from '../src/sectionedit.ts';
import { readArrangement } from '../src/alsedit.ts';

let ids = 10;
const audio = (start: number, end: number, name: string, loopStart = 0, warped = true) => `
							<AudioClip Id="${ids++}" Time="${start}">
								<CurrentStart Value="${start}" />
								<CurrentEnd Value="${end}" />
								<Loop>
									<LoopStart Value="${loopStart}" />
									<LoopEnd Value="${loopStart + end - start}" />
									<StartRelative Value="0" />
									<LoopOn Value="false" />
									<OutMarker Value="400" />
									<HiddenLoopStart Value="0" />
									<HiddenLoopEnd Value="400" />
								</Loop>
								<Name Value="${name}" />
								<SampleRef>
									<FileRef>
										<RelativePath Value="MultiTracks/${name}.wav" />
									</FileRef>
								</SampleRef>
								<IsWarped Value="${warped}" />
							</AudioClip>`;
const midi = (start: number, end: number, name: string, looped: boolean) => `
							<MidiClip Id="${ids++}" Time="${start}">
								<CurrentStart Value="${start}" />
								<CurrentEnd Value="${end}" />
								<Loop>
									<LoopStart Value="0" />
									<LoopEnd Value="${looped ? 8 : end - start}" />
									<StartRelative Value="0" />
									<LoopOn Value="${looped}" />
									<OutMarker Value="${looped ? 8 : end - start}" />
									<HiddenLoopStart Value="0" />
									<HiddenLoopEnd Value="${looped ? 8 : end - start}" />
								</Loop>
								<Name Value="${name}" />
								<Notes>
									<MidiNoteEvent Time="0" Duration="0.25" Velocity="100" />
									<MidiNoteEvent Time="1" Duration="0.25" Velocity="100" />
								</Notes>
							</MidiClip>`;
const track = (kind: string, name: string, clips: string, seq = kind === 'MidiTrack' ? 'ClipTimeable' : 'Sample') => `
		<${kind} Id="0">
			<Name>
				<EffectiveName Value="${name}" />
			</Name>
			<AutomationEnvelopes>
				<Envelopes />
			</AutomationEnvelopes>
			<DeviceChain>
				<MainSequencer>
					<${seq}>
						<ArrangerAutomation>
							<Events>${clips}
							</Events>
						</ArrangerAutomation>
					</${seq}>
				</MainSequencer>
			</DeviceChain>
		</${kind}>`;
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
 * "Way (G)": Intro 0–16, Verse 16–48, Chorus 48–80, Bridge 80–96 (tempo 72; 70 elsewhere), Ending
 * 96–112, STOP at 112. "Next (A)" 128–192 at 90, STOP at 192.
 */
function set(): string {
  ids = 10;
  const sections = [[0, 16, 'Intro'], [16, 48, 'Verse'], [48, 80, 'Chorus'], [80, 96, 'Bridge'], [96, 112, 'Ending'], [128, 192, 'Next']] as const;
  return `<?xml version="1.0" encoding="UTF-8"?>
<Ableton>
	<LiveSet>
		<Tracks>${track('MidiTrack', 'Sections', sections.map(([a, b, n]) => midi(a, b, n, true)).join(''))}${track('MidiTrack', 'Click Foundations', midi(0, 112, 'click', false) + midi(128, 192, 'click2', false))}${track('AudioTrack', 'Guide', audio(0, 112, 'Guide'))}${track('AudioTrack', 'Keys', audio(0, 112, 'Keys') + audio(128, 192, 'Keys2'))}
		</Tracks>
		<MainTrack>
			<AutomationEnvelopes>
				<Envelopes>${env(10, [[-63072000, 201]], 'EnumEvent')}${env(8, [[-63072000, 70], [80, 70], [80, 72], [96, 72], [96, 70], [128, 70], [128, 90]])}
				</Envelopes>
			</AutomationEnvelopes>
		</MainTrack>
		<Transport>
			<LoopStart Value="48" />
			<CurrentTime Value="130" />
		</Transport>
		<Locators>
			<Locators>${loc(0, 'Way (G)')}${loc(80, 'Bridge')}${loc(112, 'STOP')}${loc(128, 'Next (A)')}${loc(192, 'STOP')}
			</Locators>
		</Locators>
	</LiveSet>
</Ableton>
`;
}
const SONGS = ['Way (G)', 'Next (A)'];

/** Each track's clips: "start-end@loopStart" (plus ~StartRelative for looped ones), in file order. */
function clips(xml: string) {
  const out: Record<string, string[]> = {};
  for (const t of xml.matchAll(/<EffectiveName Value="([^"]+)" \/>[\s\S]*?<\/(?:Audio|Midi)Track>/g)) {
    out[t[1]] = [...t[0].matchAll(/<(?:Audio|Midi)Clip Id="(\d+)" Time="([^"]+)">\s*<CurrentStart Value="([^"]+)" \/>\s*<CurrentEnd Value="([^"]+)" \/>\s*<Loop>\s*<LoopStart Value="([^"]+)" \/>\s*<LoopEnd Value="([^"]+)" \/>\s*<StartRelative Value="([^"]+)" \/>\s*<LoopOn Value="(\w+)"[\s\S]*?<Name Value="([^"]*)"/g)]
      .map((m) => {
        assert.equal(m[2], m[3], 'Time is CurrentStart');
        if (m[8] === 'false') assert.equal(Number(m[6]) - Number(m[5]), Number(m[4]) - Number(m[3]), 'LoopEnd is LoopStart plus the length, as Live writes it');
        return m[8] === 'true' ? `${m[3]}-${m[4]} ${m[9]}~${m[7]}` : `${m[3]}-${m[4]}@${m[5]}`;
      });
  }
  return out;
}
const clipIds = (xml: string) => [...xml.matchAll(/<(?:Audio|Midi)Clip Id="(\d+)"/g)].map((m) => m[1]);
const locs = (xml: string) => readArrangement(xml).locators.map((l) => `${l.time} ${l.name}`);
const tempo = (xml: string) => {
  const lane = /<PointeeId Value="8" \/>[\s\S]*?<\/Events>/.exec(xml)![0];
  const ev = [...lane.matchAll(/Time="([^"]+)" Value="([^"]+)"/g)].map((m) => [Number(m[1]), Number(m[2])]);
  // The value just after t (the last point at or before it).
  return (t: number) => ev.filter(([et]) => et <= t + 1e-9).at(-1)![1];
};
const transport = (xml: string) => [/<LoopStart Value="([^"]+)" \/>\s*<CurrentTime/.exec(xml)![1], /<CurrentTime Value="([^"]+)"/.exec(xml)![1]].map(Number);

test('the pieces of the timeline for each change', () => {
  assert.deepEqual(piecesFor({ do: 'remove', from: 48, to: 80 }), [{ src: 'set', from: -Infinity, to: 48 }, { src: 'set', from: 80, to: Infinity }]);
  assert.deepEqual(piecesFor({ do: 'repeat', from: 48, to: 80, at: 80 }).map((p) => `${p.src} ${p.from}-${p.to}`), ['set -Infinity-80', 'set 48-80', 'set 80-Infinity']);
  assert.deepEqual(piecesFor({ do: 'putBack', from: 48, to: 80, at: 48 }).map((p) => p.src), ['set', 'old', 'set']);
  assert.throws(() => piecesFor({ do: 'remove', from: 48, to: 48 }), /no length/);
});

test('taking a section out: everything after it moves up, and the stems are cut where it was, as Live cuts them', () => {
  const { xml, report } = sectionXml(set(), { do: 'remove', from: 48, to: 80 }, SONGS);
  assert.deepEqual(clips(xml), {
    Sections: ['0-16 Intro~0', '16-48 Verse~0', '48-64 Bridge~0', '64-80 Ending~0', '96-160 Next~0'],
    'Click Foundations': ['0-48@0', '48-80@80', '96-160@0'],
    Guide: ['0-48@0', '48-80@80'],
    Keys: ['0-48@0', '48-80@80', '96-160@0'],
  });
  assert.deepEqual(locs(xml), ['0 Way (G)', '48 Bridge', '80 STOP', '96 Next (A)', '160 STOP']);
  const t = tempo(xml);
  assert.deepEqual([t(10), t(47), t(48), t(63), t(64), t(95), t(96)], [70, 70, 72, 72, 70, 70, 90], 'the Bridge keeps its tempo, and so does the next song');
  assert.deepEqual(transport(xml), [48, 98], 'the loop start was in the Chorus: now where it was cut; the playhead moved up with its song');
  assert.equal(report.length, -32);
  assert.equal(report.clipsRemoved, 1, 'the Chorus clip on Sections');
  assert.deepEqual(new Set(clipIds(xml)).size, clipIds(xml).length, 'every clip has its own Id');
  assert.ok(clipIds(xml).includes('16'), 'the first piece of a clip keeps its Id');
});

test('taking out the first section: the song\'s locator stays at its start', () => {
  const { xml } = sectionXml(set(), { do: 'remove', from: 0, to: 16 }, SONGS);
  assert.deepEqual(locs(xml), ['0 Way (G)', '64 Bridge', '96 STOP', '112 Next (A)', '176 STOP']);
  assert.deepEqual(clips(xml).Keys, ['0-96@16', '112-176@0'], 'starts 16 beats into the stem');
});

test('adding another Chorus after the Chorus: everything after it moves down, the copy plays the same part of the stems', () => {
  const { xml, report } = sectionXml(set(), { do: 'repeat', from: 48, to: 80, at: 80 }, SONGS);
  assert.deepEqual(clips(xml), {
    Sections: ['0-16 Intro~0', '16-48 Verse~0', '48-80 Chorus~0', '80-112 Chorus~0', '112-128 Bridge~0', '128-144 Ending~0', '160-224 Next~0'],
    'Click Foundations': ['0-80@0', '80-112@48', '112-144@80', '160-224@0'],
    Guide: ['0-80@0', '80-112@48', '112-144@80'],
    Keys: ['0-80@0', '80-112@48', '112-144@80', '160-224@0'],
  });
  assert.deepEqual(locs(xml), ['0 Way (G)', '112 Bridge', '144 STOP', '160 Next (A)', '224 STOP']);
  const t = tempo(xml);
  assert.deepEqual([t(79), t(80), t(111), t(112), t(127), t(128), t(160)], [70, 70, 70, 72, 72, 70, 90]);
  assert.equal(report.length, 32);
  assert.deepEqual(new Set(clipIds(xml)).size, clipIds(xml).length);
});

test('adding a Bridge again: its locator comes with the copy, its tempo too; a song\'s locator is never copied', () => {
  const { xml } = sectionXml(set(), { do: 'repeat', from: 80, to: 96, at: 96 }, SONGS);
  assert.deepEqual(locs(xml), ['0 Way (G)', '80 Bridge', '96 Bridge', '128 STOP', '144 Next (A)', '208 STOP']);
  const t = tempo(xml);
  assert.deepEqual([t(95), t(96), t(111), t(112)], [72, 72, 72, 70]);
  const intro = sectionXml(set(), { do: 'repeat', from: 0, to: 16, at: 16 }, SONGS).xml;
  assert.deepEqual(locs(intro), ['0 Way (G)', '96 Bridge', '128 STOP', '144 Next (A)', '208 STOP'], 'the Intro again, without a second "Way (G)"');
});

test('putting a section back brings back exactly what was there', () => {
  const before = set();
  const removed = sectionXml(before, { do: 'remove', from: 48, to: 80 }, SONGS).xml;
  const { xml, report } = sectionXml(removed, { do: 'putBack', from: 48, to: 80, at: 48 }, SONGS, before);
  assert.equal(report.length, 32);
  assert.deepEqual(locs(xml), locs(before));
  const t0 = tempo(before);
  const t1 = tempo(xml);
  for (let b = 0; b < 200; b += 0.5) assert.equal(t1(b), t0(b), `tempo at ${b}`);
  // The same sound at every moment (clips cut in more pieces, but each piece plays the same part).
  const at = (x: string) => Object.fromEntries(Object.entries(clips(x)).map(([k, v]) => [k, (b: number) => {
    const c = v.find((s) => { const [a, e] = s.split(/[-@ ~]/).map(Number); return b >= a && b < e; });
    if (!c) return null;
    const [a, , rest] = c.split(/[-@ ]/);
    return c.includes('@') ? Number(rest) + (b - Number(a)) : c.split(' ')[1].split('~')[0];
  }]));
  const was = at(before);
  const now = at(xml);
  for (const name of Object.keys(was)) for (let b = 0; b < 200; b += 0.5) assert.equal(now[name](b), was[name](b), `${name} at ${b}`);
});

test('a section can\'t be put back after the tracks have changed', () => {
  const before = set();
  const removed = sectionXml(before, { do: 'remove', from: 48, to: 80 }, SONGS).xml.replace('<EffectiveName Value="Keys" />', '<EffectiveName Value="Piano" />');
  assert.throws(() => sectionXml(removed, { do: 'putBack', from: 48, to: 80, at: 48 }, SONGS, before), /the tracks have changed/);
});

test('a stem that isn\'t warped can\'t be cut at a section\'s edge', () => {
  const xml = set().replace(/<IsWarped Value="true" \/>/, '<IsWarped Value="false" />');
  assert.throws(() => sectionXml(xml, { do: 'remove', from: 48, to: 80 }, SONGS), /"Guide" isn't warped/);
});

test('the check reads the changed set back and stops if anything is wrong', () => {
  const before = set();
  const edit: SectionEdit = { do: 'remove', from: 48, to: 80 };
  const good = sectionXml(before, edit, SONGS).xml;
  assert.doesNotThrow(() => checkResult(before, good, edit, -32, SONGS));
  assert.throws(() => checkResult(before, good.replace('<Time Value="96" />', '<Time Value="100" />'), edit, -32, SONGS), /"Next \(A\)" would be at beat 100, not 96.*nothing was changed/);
  assert.throws(() => checkResult(before, good.replace('MultiTracks/Keys2.wav', 'MultiTracks/Other.wav'), edit, -32, SONGS), /a sound file left "Keys"/);
  assert.throws(() => checkResult(before, good.replace('</Ableton>', ''), edit, -32, SONGS), /didn't read back/);
});

test('on the file itself (gzipped), with the set as it was for putting back', () => {
  const als = gzipSync(set());
  const out = sectionAls(als, { do: 'remove', from: 80, to: 96 }, SONGS);
  assert.deepEqual(locs(gunzipSync(out.als).toString('utf8')), ['0 Way (G)', '96 STOP', '112 Next (A)', '176 STOP'], 'the Bridge locator went with it');
  assert.deepEqual(out.report.locatorsRemoved, ['Bridge']);
  const back = sectionAls(out.als, { do: 'putBack', from: 80, to: 96, at: 80 }, SONGS, als);
  assert.deepEqual(locs(gunzipSync(back.als).toString('utf8')), locs(set()));
});

test('a song\'s first section put back (or added again at its start) goes after the song\'s locator', () => {
  // On Jeremy's Nov 29 set, putting back a Count Off pushed "You've Already Won (Ab)" 4 beats late.
  const before = set();
  const removed = sectionXml(before, { do: 'remove', from: 0, to: 16 }, SONGS).xml;
  const back = sectionXml(removed, { do: 'putBack', from: 0, to: 16, at: 0 }, SONGS, before).xml;
  assert.deepEqual(locs(back), locs(before));
  assert.deepEqual(clips(back).Keys, ['0-16@0', '16-112@16', '128-192@0']);
  const again = sectionXml(before, { do: 'repeat', from: 0, to: 16, at: 0 }, SONGS).xml;
  assert.deepEqual(locs(again), ['0 Way (G)', '96 Bridge', '128 STOP', '144 Next (A)', '208 STOP']);
  // The next song's locator at the cut is not this song's: it moves on.
  const next = sectionXml(before, { do: 'repeat', from: 96, to: 112, at: 128 }, SONGS).xml;
  assert.deepEqual(locs(next), ['0 Way (G)', '80 Bridge', '112 STOP', '144 Next (A)', '208 STOP']);
});

test('a section put back after its song changed key comes back in the key the song is in now', () => {
  // The Keys stem's clips are given a Transpose; the click is never transposed.
  const pitched = (xml: string, pitch: number) => xml.replace(/(<Name Value="(Keys|Click[^"]*|Keys2)" \/>\s*<SampleRef>)/g, (m, all, name) =>
    `<PitchCoarse Value="${name.startsWith('Click') ? 0 : pitch}" />\n${all}`);
  const pitches = (xml: string) => {
    const keys = [...xml.matchAll(/<(?:Audio|Midi)Track [\s\S]*?<\/(?:Audio|Midi)Track>/g)].map((m) => m[0]).find((t) => t.includes('<EffectiveName Value="Keys" />'))!;
    return [...keys.matchAll(/<CurrentStart Value="([^"]+)" \/>[\s\S]*?<PitchCoarse Value="([^"]+)" \/>/g)].map((m) => `${m[1]}:${m[2]}`);
  };
  const before = pitched(set(), -1);
  assert.ok(pitches(before).length >= 2, 'the test set has transposed stems');
  const removed = sectionXml(before, { do: 'remove', from: 48, to: 80 }, SONGS).xml;
  // Since then the first song went from G to A (+2, its marker with it); the second song didn't.
  const moved = removed.replace('Way (G)', 'Way (A)').replace(/<EffectiveName Value="Keys" \/>[\s\S]*?<\/AudioTrack>/, (t) => {
    let n = 0;
    return t.replace(/<PitchCoarse Value="-1" \/>/g, (p) => (n++ < 2 ? '<PitchCoarse Value="1" />' : p));
  });
  assert.deepEqual(pitches(moved), ['0:1', '48:1', '96:-1']);
  const now = ['Way (A)', 'Next (A)'];
  const back = sectionXml(moved, { do: 'putBack', from: 48, to: 80, at: 48 }, now, before).xml;
  assert.deepEqual(pitches(back), ['0:1', '48:1', '80:1', '128:-1'], 'the piece put back is at +1 too, not the old -1');
  // Nothing changed since: exactly as it was.
  const same = sectionXml(removed, { do: 'putBack', from: 48, to: 80, at: 48 }, SONGS, before).xml;
  assert.deepEqual(new Set(pitches(same).map((p) => p.split(':')[1])), new Set(['-1']));
});

test('a song with & in its name: its locator is known, never lost or copied', () => {
  const amp = set().replaceAll('Way (G)', 'Way &amp; Truth (G)');
  const names = ['Way & Truth (G)', 'Next (A)'];
  const at0 = (xml: string) => readArrangement(xml).locators.filter((l) => l.name.startsWith('Way')).map((l) => l.time);
  assert.deepEqual(at0(sectionXml(amp, { do: 'remove', from: 0, to: 16 }, names).xml), [0]);
  assert.deepEqual(at0(sectionXml(amp, { do: 'repeat', from: 0, to: 16, at: 16 }, names).xml), [0]);
  assert.throws(() => sectionXml(amp, { do: 'remove', from: 0, to: 16 }, ['Another (G)']), /couldn't find the song's locator/);
});

test('cut clips: fades stay at the clip\'s own ends, a loop\'s run-up stays where it was, copied locators get Ids of their own', () => {
  const fades = '<Fades><FadeInLength Value="2" /><FadeOutLength Value="8" /><IsDefaultFadeIn Value="false" /><IsDefaultFadeOut Value="false" /></Fades>';
  const xml = set().replace(/(<Name Value="Keys" \/>)/, `$1${fades}`)
    .replace(/(<CurrentEnd Value="48" \/>[\s\S]*?<StartRelative Value=")0/, '$1-4');
  const out = sectionXml(xml, { do: 'remove', from: 40, to: 80 }, ['Way (G)', 'Next (A)']).xml;
  const keys = [...out.matchAll(/<AudioClip [\s\S]*?<\/AudioClip>/g)].map((m) => m[0]).filter((c) => c.includes('<Name Value="Keys" />'));
  assert.deepEqual(keys.map((c) => [/FadeInLength Value="([^"]*)/.exec(c)![1], /FadeOutLength Value="([^"]*)/.exec(c)![1]]), [['2', '0'], ['0', '8']]);
  const verse = [...out.matchAll(/<MidiClip [\s\S]*?<\/MidiClip>/g)].map((m) => m[0]).find((c) => c.includes('<Name Value="Verse" />'))!;
  assert.match(verse, /<StartRelative Value="-4" \/>/, 'only its end was cut');
  let n = 0;
  const own = set().replace(/<Locator Id="0">/g, () => `<Locator Id="${n++}">`);
  const twice = sectionXml(own, { do: 'repeat', from: 80, to: 96, at: 96 }, ['Way (G)', 'Next (A)']).xml;
  const locatorIds = [...twice.matchAll(/<Locator Id="(\d+)">/g)].map((m) => m[1]);
  assert.equal(locatorIds.length, n + 1);
  assert.equal(new Set(locatorIds).size, locatorIds.length);
});

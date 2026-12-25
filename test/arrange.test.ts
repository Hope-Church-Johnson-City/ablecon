// Separating songs in the set open in Live (src/arrange.ts and the controller's separate): finding the
// saved set that is exactly what Live has open, keeping a backup, writing the edit, opening it again.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { backupName, differences, findSavedSet, separateOpenSet, type OpenSet } from '../src/arrange.ts';
import type { SectionEdit } from '../src/sectionedit.ts';
import { readArrangement } from '../src/alsedit.ts';
import { LiveClient } from '../src/liveClient.ts';
import { Controller } from '../src/controller.ts';
import { FakeLive, demoSet } from './fakeLive.ts';
import type { TrackInfo } from '../src/types.ts';

/** A saved set: Second (112) runs into Third (200); Second's keys stem ends at 206. */
function savedSet(pitch = 0): string {
  const clip = (id: number, start: number, end: number, name: string) => `
							<AudioClip Id="${id}" Time="${start}">
								<CurrentStart Value="${start}" />
								<CurrentEnd Value="${end}" />
								<Name Value="${name}" />
								<PitchCoarse Value="${pitch}" />
							</AudioClip>`;
  const track = (name: string, clips: string) => `
		<AudioTrack Id="1">
			<Name>
				<EffectiveName Value="${name}" />
			</Name>
			<DeviceChain>
				<MainSequencer>
					<Sample>
						<ArrangerAutomation>
							<Events>${clips}
							</Events>
						</ArrangerAutomation>
					</Sample>
				</MainSequencer>
			</DeviceChain>
		</AudioTrack>`;
  const loc = (id: number, time: number, name: string) => `
				<Locator Id="${id}">
					<Time Value="${time}" />
					<Name Value="${name}" />
					<IsSongStart Value="false" />
				</Locator>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<Ableton>
	<LiveSet>
		<Tracks>${track('Click', clip(0, 0, 100, 'c1') + clip(1, 112, 200, 'c2') + clip(2, 200, 300, 'c3'))}${track('Keys', clip(0, 112, 206, 'k2') + clip(1, 200, 300, 'k3'))}
		</Tracks>
		<Locators>
			<Locators>${loc(0, 0, 'First (G)')}${loc(1, 100, 'STOP')}${loc(2, 112, 'Rock &amp; Roll (A)')}${loc(3, 200, 'Third (D)')}${loc(4, 300, 'STOP')}
			</Locators>
		</Locators>
	</LiveSet>
</Ableton>
`;
}

/** What Live reports for that set. */
function openSet(pitch = 0, over: Partial<OpenSet> = {}): OpenSet {
  const c = (index: number, start: number, end: number, name: string) => ({ index, name, start, end, isAudio: true, warping: true, pitch });
  const t = (name: string, clips: TrackInfo['clips']): TrackInfo => ({ index: 0, name, parents: [], isMidi: false, isAudio: true, isGroup: false, pitchDevices: [], clips });
  return {
    cues: [{ name: 'First (G)', time: 0 }, { name: 'STOP', time: 100 }, { name: 'Rock & Roll (A)', time: 112 }, { name: 'Third (D)', time: 200 }, { name: 'STOP', time: 300 }],
    tracks: [t('Click', [c(0, 0, 100, 'c1'), c(1, 112, 200, 'c2'), c(2, 200, 300, 'c3')]), t('Keys', [c(0, 112, 206, 'k2'), c(1, 200, 300, 'k3')])],
    ...over,
  };
}

test('the saved set must be exactly what Live has open (apart from Ablecon\'s own key changes)', () => {
  const saved = readArrangement(savedSet());
  assert.equal(differences(saved, openSet()), null, 'the same: names with & match');
  const moved = openSet();
  moved.cues[3].time = 204;
  assert.match(differences(saved, moved)!, /locator "Third \(D\)" isn't the same/);
  const extra = openSet();
  extra.tracks[1].clips.push({ index: 2, name: 'new', start: 400, end: 410, isAudio: true, warping: true, pitch: 0 });
  assert.match(differences(saved, extra)!, /5 clips, Live has 6/);
  const shifted = openSet();
  shifted.tracks[0].clips[2].start = 201;
  assert.match(differences(saved, shifted)!, /a clip on "Click" at beat 201 isn't in the saved set/);
  assert.match(differences(saved, openSet(-3))!, /transposed -3 in Live but 0 in the saved set/, 'transposed in Live and not saved');
  assert.equal(differences(saved, openSet(-3, { ableconPitch: () => -3 })), null, 'Ablecon\'s own key change: fine, it applies it again');
});

async function project() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ablecon-arrange-'));
  const file = path.join(dir, 'Sunday.als');
  await writeFile(file, gzipSync(savedSet()));
  return { dir, file };
}

test('the saved set is found among the sets on this Mac; backups and older or different sets are passed over', async () => {
  const { dir, file } = await project();
  const other = path.join(dir, 'Last week.als');
  await writeFile(other, gzipSync(savedSet().replace('Third (D)', 'Other Song (E)')));
  await mkdir(path.join(dir, 'Backup'));
  const backup = path.join(dir, 'Backup', 'Sunday [old].als');
  await writeFile(backup, gzipSync(savedSet()));
  const broken = path.join(dir, 'Broken.als');
  await writeFile(broken, 'not a set');
  const files = async () => [broken, backup, other, file];
  assert.deepEqual(await findSavedSet(openSet(), { files }), { file });

  const old = new Date(Date.now() - 90 * 86400_000);
  await utimes(file, old, old);
  const stale = await findSavedSet(openSet(), { files }) as { error: string };
  assert.ok(!('file' in stale), 'only sets saved recently');
  assert.match(stale.error, /Last week\.als: locator "Third \(D\)" isn't the same/, 'says which recent set came closest');
  assert.match((await findSavedSet(openSet(), { files: async () => [file] }) as { error: string }).error, /couldn't find this set saved/);
  await utimes(file, new Date(), new Date());

  const unsaved = openSet();
  unsaved.cues[3].time = 204;
  const r = await findSavedSet(unsaved, { files }) as { error: string };
  assert.match(r.error, /Sunday\.als: locator "Third \(D\)" isn't the same/);
  assert.match(r.error, /Save the set in Live \(⌘S\)/);
});

test('separating keeps a backup, writes the separated set, and opens it in Live again', async () => {
  const { dir, file } = await project();
  const before = await readFile(file);
  const opened: string[] = [];
  const now = new Date(2026, 10, 30, 18, 15, 2);
  const done = await separateOpenSet(openSet(), 200, { files: async () => [file], open: async (f) => void opened.push(f), now });
  assert.equal(done.backup, path.join(dir, 'Backup', 'Sunday [2026-11-30 181502].als'), "Live's own backup naming");
  assert.deepEqual(await readFile(done.backup), before, 'the set as it was');
  const after = readArrangement(gunzipSync(await readFile(file)).toString('utf8'));
  assert.deepEqual(after.locators.map((l) => `${l.time} ${l.name}`), ['0 First (G)', '100 STOP', '112 Rock &amp; Roll (A)', '206 STOP', '216 Third (D)', '316 STOP']);
  assert.deepEqual(opened, [file], 'Live is asked to open it again');
  assert.deepEqual(await readdir(dir), ['Backup', 'Sunday.als'], 'no temporary file left behind');
  assert.equal(backupName('/a/Set.als', now), '/a/Backup/Set [2026-11-30 181502].als');
});

test('nothing is written when the saved set is not what Live has open', async () => {
  const { dir, file } = await project();
  const before = await readFile(file);
  const unsaved = openSet();
  unsaved.tracks[0].clips[2].start = 201;
  let opened = false;
  await assert.rejects(separateOpenSet(unsaved, 200, { files: async () => [file], open: async () => void (opened = true) }), /Save the set in Live/);
  assert.deepEqual(await readFile(file), before);
  assert.equal(existsSync(path.join(dir, 'Backup')), false);
  assert.equal(opened, false);
});

// ---- the controller --------------------------------------------------------------------------

async function setup() {
  const live = demoSet();
  live.cues = live.cues.filter((c) => c.name !== '--'); // First runs straight into Second
  const fake = new FakeLive(live);
  const port = await fake.start();
  const client = new LiveClient({ port, timeoutMs: 500, heartbeatMs: 60_000 });
  const controller = new Controller(client, path.join(await mkdtemp(path.join(os.tmpdir(), 'ablecon-sep-')), 's.json'));
  controller.scanSettleMs = 5;
  await controller.init();
  await client.start();
  const end = Date.now() + 3000;
  while (controller.songs.length < 2) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
  const id = (name: string) => controller.songs.find((s) => s.name === name)!.id;
  return { fake, controller, id, done: () => { client.stop(); fake.close(); } };
}

test('a song joined to the one before can be separated; what Live has open is passed on', async () => {
  const { fake, controller, id, done } = await setup();
  try {
    const rows = controller.snapshot().rows;
    assert.equal(rows.find((r) => r.name === 'Second')!.joinedTo, 'First');
    assert.equal(rows.find((r) => r.name === 'First')!.joinedTo, null);

    let got: { open: OpenSet; at: number } | null = null;
    controller.separateSet = async (open, at) => {
      got = { open, at };
      return { file: '/x.als', backup: '/Backup/x.als', report: { at, shift: 12, stopAt: at, clips: 3, locators: 1, automationPoints: 0, heldPoints: 0, tails: [] } };
    };
    const notices: string[] = [];
    controller.on('notice', (n) => notices.push(n.text));
    await controller.setKey(id('Second'), 2);
    await controller.separate(id('Second'));
    assert.equal(got!.at, 40, "at Second's start");
    assert.deepEqual(got!.open.cues.map((c) => c.name), ['*First', 'Verse', 'Chorus', '*Second', 'Verse', 'Chorus']);
    assert.equal(got!.open.tracks.reduce((n, t) => n + t.clips.length, 0), 4, 'every clip in the set');
    assert.equal(got!.open.ableconPitch!(40), 2, "Second's clips may carry Ablecon's key change");
    assert.equal(got!.open.ableconPitch!(0), null);
    assert.ok(notices.some((n) => /Separated: STOP after "First", and "Second" and everything after it 12 beats later/.test(n)), notices.join(' | '));
    assert.ok(notices.some((n) => /Live is opening "x" again/.test(n)), 'says which saved set it changed');

    // Picked as Stop in the setlist: First stops there, though AutoLink was chosen for it before they were joined.
    const now = controller as unknown as { file: { transitions?: Record<string, string> } };
    now.file = { ...now.file, transitions: { [id('First')]: 'link' } };
    await controller.separate(id('Second'));
    assert.equal(now.file.transitions![id('First')], 'link', "Session Builder's Separate leaves the choice alone");
    await controller.separate(id('Second'), true);
    assert.equal(now.file.transitions![id('First')], 'stop');

    await assert.rejects(controller.separate(id('First')), /doesn't run straight on from another song/);
    fake.set.playing = true;
    fake.pushPosition();
    const until = Date.now() + 2000;
    while (!controller.position.playing && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
    await assert.rejects(controller.separate(id('Second')), /Stop Live first/);
  } finally {
    done();
  }
});

test('a join at the Ending is remembered, and separating those songs asks for that Ending back', async () => {
  const { controller, id, done } = await setup();
  try {
    const file = () => (controller as unknown as { file: { joins?: unknown[] } }).file;
    const cut = { cut: 28, stop: 32, next: 40 };
    controller.changeSet = async (_open, _songs, change) => ({
      file: '/x.als', backup: '/Backup/before.als',
      report: { change, clipsMoved: 0, clipsRemoved: 0, locatorsRemoved: ['STOP'], pointsAdded: 0, pointsRemoved: 0, starts: [], joined: cut },
    });
    await controller.changeSession(id('Second'), 'join');
    await controller.changeSession(id('Second'), 'join'); // joined again later: only the newest counts
    assert.deepEqual(file().joins, [{ name: 'First', backup: '/Backup/before.als', ...cut }]);
    const got: unknown[] = [];
    controller.separateSet = async (_open, at, _step, joined) => {
      got.push(joined);
      if (got.length === 1) throw new Error('no');
      return { file: '/x.als', backup: '/Backup/x.als', report: { at, shift: 12, stopAt: at, clips: 3, locators: 1, automationPoints: 0, heldPoints: 0, tails: [] } };
    };
    await assert.rejects(controller.separate(id('Second')), /no/);
    assert.equal(file().joins?.length, 1, 'still remembered when it failed');
    await controller.separate(id('Second'), true);
    assert.deepEqual(got[1], { name: 'First', backup: '/Backup/before.als', ...cut });
    assert.equal(file().joins, undefined, 'put back: forgotten');
    await controller.separate(id('Second'));
    assert.equal(got[2], undefined, "songs Ablecon didn't join: plain Separate");
  } finally {
    done();
  }
});

test('Session Builder\'s other changes: what each button asks for, and only while Live is stopped', async () => {
  const { fake, controller, id, done } = await setup();
  try {
    const asked: Array<{ change: unknown; songs: string; sections: string }> = [];
    controller.changeSet = async (_open, songs, change, sectionsTrack) => {
      asked.push({ change, songs: songs.map((s) => `${s.name} ${s.start}-${s.end}${s.stopAtEnd ? ' STOP' : ''}`).join(', '), sections: sectionsTrack });
      return { report: { change, clipsMoved: 0, clipsRemoved: 0, locatorsRemoved: [], pointsAdded: 0, pointsRemoved: 0, starts: [] } };
    };
    const notices: string[] = [];
    controller.on('notice', (n) => notices.push(n.text));
    for (const what of ['join', 'up', 'down', 'remove', 'gapMore', 'gapLess'] as const) await controller.changeSession(id('Second'), what);
    assert.deepEqual(asked.map((a) => a.change), [
      { do: 'join', song: 1 }, { do: 'move', song: 1, by: -1 }, { do: 'move', song: 1, by: 1 },
      { do: 'remove', song: 1 }, { do: 'gap', song: 1, beats: 4 }, { do: 'gap', song: 1, beats: -4 },
    ]);
    assert.equal(asked[0].songs, 'First 0-40, Second 40-72', 'the songs as Live has them, in order (the last runs to the end)');
    assert.equal(asked[0].sections, 'Sections');
    assert.ok(notices.some((n) => n.startsWith('Done: "Second" taken out of the set.')), notices.join(' | '));

    controller.changeSet = async () => { throw new Error('"First" runs straight into "Second": separate them first'); };
    await assert.rejects(controller.changeSession(id('Second'), 'up'), /separate them first/);
    await assert.rejects(controller.changeSession(id('Second'), 'sideways' as never), /unknown change/);

    fake.set.playing = true;
    fake.pushPosition();
    const until = Date.now() + 2000;
    while (!controller.position.playing && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
    await assert.rejects(controller.changeSession(id('Second'), 'join'), /Stop Live first/);
  } finally {
    done();
  }
});

test('Session Builder\'s sections: take one out (remembered), add one again, put one back', async () => {
  const { fake, controller, id, done } = await setup();
  try {
    const asked: Array<{ edit: SectionEdit; names: string[]; old: string | null }> = [];
    let n = 0;
    controller.sectionSet = async (_open, edit, names, old) => {
      asked.push({ edit, names, old });
      return { file: '/Sets/x.als', backup: `/Sets/Backup/x [${++n}].als`, report: { edit, length: 0, clipsCut: 0, clipsAdded: 0, clipsRemoved: 0, locatorsAdded: [], locatorsRemoved: [], pointsAdded: 0 } };
    };
    const notices: string[] = [];
    controller.on('notice', (x) => notices.push(x.text));
    const second = id('Second');
    // Second: Verse 40–56, Chorus 56–72.
    await controller.changeSection(second, 'remove', 0);
    assert.deepEqual(asked[0], { edit: { do: 'remove', from: 40, to: 56 }, names: ['*First', '*Second'], old: null }, 'only the songs\' own locators, never "Verse"');
    let removed = controller.snapshot().rows.find((r) => r.name === 'Second')!.removed;
    assert.deepEqual(removed.map((r) => [r.name, r.at, r.from, r.to, r.backup]), [['Verse', 0, 40, 56, '/Sets/Backup/x [1].als']]);
    assert.ok(notices.some((t) => /"Verse" taken out of "Second".*Put back/.test(t)), notices.join(' | '));

    await controller.changeSection(second, 'repeat', 1, 0);
    assert.deepEqual(asked[1].edit, { do: 'repeat', from: 56, to: 72, at: 56 }, 'another Chorus after the Verse');
    assert.ok(notices.some((t) => /another "Chorus" after "Verse" in "Second"/.test(t)));

    await controller.putBackSection(second, removed[0].id);
    assert.deepEqual(asked[2], { edit: { do: 'putBack', from: 40, to: 56, at: 40 }, names: ['*First', '*Second'], old: '/Sets/Backup/x [1].als' }, 'from the set as it was');
    assert.deepEqual(controller.snapshot().rows.find((r) => r.name === 'Second')!.removed, [], 'no longer remembered once it\'s back');
    assert.ok(notices.some((t) => /"Verse" is back in "Second", where it was/.test(t)));

    await controller.changeSection(second, 'remove', 1);
    removed = controller.snapshot().rows.find((r) => r.name === 'Second')!.removed;
    await controller.forgetSection(second, removed[0].id);
    assert.deepEqual(controller.snapshot().rows.find((r) => r.name === 'Second')!.removed, []);
    await assert.rejects(controller.putBackSection(second, 'nope'), /isn't remembered any more/);
    await assert.rejects(controller.changeSection(second, 'repeat', 0), /say where the section goes/);

    fake.set.playing = true;
    fake.pushPosition();
    const until = Date.now() + 2000;
    while (!controller.position.playing && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
    await assert.rejects(controller.changeSection(second, 'remove', 0), /Stop Live first/);
  } finally {
    done();
  }
});

test('a removed section is remembered where it goes back when another is taken out before it', async () => {
  const { controller, id, done } = await setup();
  try {
    controller.sectionSet = async (_open, edit) => ({ backup: '/b.als', report: { edit, length: 0, clipsCut: 0, clipsAdded: 0, clipsRemoved: 0, locatorsAdded: [], locatorsRemoved: [], pointsAdded: 0 } });
    const first = id('First'); // Verse 0–16, Chorus 16–40 (runs into Second)
    await controller.changeSection(first, 'remove', 1); // Chorus out: goes back at 16
    await controller.changeSection(first, 'remove', 0); // then the Verse (0–16) out too
    assert.deepEqual(controller.snapshot().rows.find((r) => r.name === 'First')!.removed.map((r) => `${r.name} ${r.at}`), ['Verse 0', 'Chorus 0'],
      'the Chorus now goes back at the song\'s start, behind the Verse (listed in the song\'s order since 1.25.1)');
    // Put back in either order, the Verse ends up before the Chorus.
    const verse = controller.file.removed![first][0];
    await controller.putBackSection(first, verse.id);
    assert.deepEqual(controller.file.removed![first].map((r) => `${r.name} ${r.at}`), ['Chorus 16'], 'behind the Verse that is back');
  } finally {
    done();
  }
});

test('Session Builder\'s Swap: a prepped song in for a song (remembered), and swapped back', async () => {
  const { fake, controller, id, done } = await setup();
  try {
    const asked: Array<{ songs: string; k: number; source: unknown }> = [];
    controller.swapSet = async (_open, songs, k, source) => {
      asked.push({ songs: songs.map((s) => `${s.name} ${s.start}-${s.end}${s.stopAtEnd ? ' STOP' : ''}`).join(', '), k, source });
      return { file: '/Sets/x.als', backup: `/Sets/Backup/x [${asked.length}].als`, copied: 12 };
    };
    controller.findSession = async (file) => (file === '/Songs/New/New-4:4-70.als' ? { file, song: 'New Song' } : null);
    const notices: string[] = [];
    controller.on('notice', (x) => notices.push(x.text));
    await assert.rejects(controller.swapSong(id('Second'), '/elsewhere/x.als'), /isn't a prepped song session on the MultiTracks drive/);
    await controller.swapSong(id('Second'), '/Songs/New/New-4:4-70.als');
    assert.deepEqual(asked[0], { songs: 'First 0-40, Second 40-72', k: 1, source: { session: '/Songs/New/New-4:4-70.als', title: 'New Song' } });
    assert.ok(notices.some((t) => /"New Song" is in the set where "Second" was \(12 stems copied into the project\).*Swap back/.test(t)), notices.join(' | '));
    const swaps = controller.snapshot().rows.length && (controller as unknown as { file: { swaps: unknown[] } }).file.swaps;
    assert.deepEqual((swaps as Array<{ oldName: string; newName: string; backup: string; start: number; next: number | null; stopAtEnd: boolean }>).map((r) => [r.oldName, r.newName, r.backup, r.start, r.next, r.stopAtEnd]),
      [['Second', 'New Song', '/Sets/Backup/x [1].als', 40, null, false]], 'the last song (no STOP after it in the fake)');
    // (The fake Live still has "Second": swap back is asked for the song named as the new one.)
    await assert.rejects(controller.swapBack(id('Second')), /doesn't remember what "Second" was swapped in for/);
    (controller as unknown as { file: { swaps: Array<{ newName: string }> } }).file.swaps[0].newName = 'Second';
    await controller.swapBack(id('Second'));
    assert.deepEqual(asked[1], { songs: 'First 0-40, Second 40-72', k: 1, source: { backup: '/Sets/Backup/x [1].als', songs: [{ name: 'Second', start: 40, end: Infinity, stopAtEnd: false }], index: 0, title: 'Second' } });
    assert.equal((controller as unknown as { file: { swaps?: unknown[] } }).file.swaps, undefined, 'no longer remembered once it\'s back');
    assert.ok(notices.some((t) => /"Second" is back where "Second" was, exactly as it was/.test(t)));

    fake.set.playing = true;
    fake.pushPosition();
    const until = Date.now() + 2000;
    while (!controller.position.playing && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
    await assert.rejects(controller.swapSong(id('Second'), '/Songs/New/New-4:4-70.als'), /Stop Live first/);
  } finally {
    done();
  }
});

test('saved sets in the MultiTracks folder are found even when Spotlight doesn\'t index that drive (another Mac)', async () => {
  const { savedSets, setSavedSetFolders } = await import('../src/arrange.ts');
  const root = await mkdtemp(path.join(os.tmpdir(), 'ablecon-sets-'));
  const project = path.join(root, 'Sessions & Temps', 'Sunday 12 06 26 Project');
  await mkdir(path.join(project, 'Backup'), { recursive: true });
  await mkdir(path.join(project, 'MultiTracks'), { recursive: true });
  await writeFile(path.join(project, 'Sunday 12 06 26.als'), 'x');
  await writeFile(path.join(project, 'Backup', 'Sunday 12 06 26 [2026-12-01 120000].als'), 'x');
  await writeFile(path.join(project, 'MultiTracks', 'not a set.als'), 'x');
  setSavedSetFolders(async () => [path.join(root, 'Sessions & Temps')]);
  try {
    const found = (await savedSets()).filter((f) => f.startsWith(root));
    assert.deepEqual(found, [path.join(project, 'Sunday 12 06 26.als')], 'the set, not its backups or anything in MultiTracks');
  } finally {
    setSavedSetFolders(async () => []);
  }
});

test('a song taken out with Remove is remembered, and Put back asks for it from the set as it was', async () => {
  const live = demoSet(); // First (0–40, STOP at 32), Second (40–72)
  const fake = new FakeLive(live);
  const port = await fake.start();
  const client = new LiveClient({ port, timeoutMs: 500, heartbeatMs: 60_000 });
  const controller = new Controller(client, path.join(await mkdtemp(path.join(os.tmpdir(), 'ablecon-putback-')), 's.json'));
  controller.scanSettleMs = 5;
  await controller.init();
  await client.start();
  try {
    const end = Date.now() + 3000;
    while (controller.songs.length < 2) {
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 10));
    }
    const id = (name: string) => controller.songs.find((s) => s.name === name)!.id;
    controller.changeSet = async (_open, _songs, change) => ({ file: '/Sets/x.als', backup: '/Sets/Backup/x [1].als', report: { change, clipsMoved: 0, clipsRemoved: 0, locatorsRemoved: [], pointsAdded: 0, pointsRemoved: 0, starts: [] } });
    const asked: unknown[] = [];
    controller.putBackSet = async (_open, songs, source) => { asked.push({ songs: songs.map((s) => s.name), source }); return { file: '/Sets/x.als', backup: '/Sets/Backup/x [2].als' }; };
    const notices: string[] = [];
    controller.on('notice', (n) => notices.push(n.text));
    await controller.changeSession(id('Second'), 'remove');
    assert.deepEqual(controller.snapshot().removedSongs.map((r) => r.name), ['Second']);
    assert.ok(notices.some((t) => /"Second" taken out of the set \(Ablecon remembers it: Put back/.test(t)), notices.join(' | '));
    const rec = controller.snapshot().removedSongs[0];
    await controller.putBackSong(rec.id);
    assert.deepEqual(asked[0], {
      songs: ['First', 'Second'], // (the fake Live doesn't take it out)
      source: { backup: '/Sets/Backup/x [1].als', songs: [{ name: 'First', start: 0, end: 32, stopAtEnd: true }, { name: 'Second', start: 40, end: 72, stopAtEnd: false }], index: 1, title: 'Second' },
    }, 'from the set as it was: the song before it and the song itself (it was the last)');
    assert.deepEqual(controller.snapshot().removedSongs, [], 'no longer remembered once it\'s back');
    assert.ok(notices.some((t) => /"Second" is back in the set where it was, exactly as it was/.test(t)));
    await controller.changeSession(id('Second'), 'remove');
    await controller.forgetRemovedSong(controller.snapshot().removedSongs[0].id);
    assert.deepEqual(controller.snapshot().removedSongs, []);
    await assert.rejects(controller.putBackSong('nope'), /doesn't remember that song/);
  } finally {
    client.stop();
    fake.close();
  }
});

test('a change to the saved set reports its steps for the progress bar, in order, ending at "Done"', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ablecon-steps-'));
  const file = path.join(dir, 'Sunday.als');
  await writeFile(file, gzipSync(savedSet()));
  const steps: Array<[string, number]> = [];
  await separateOpenSet(openSet(), 200, { files: async () => [file], open: async () => {}, step: (text, f) => steps.push([text, f]) });
  assert.deepEqual(steps.map(([t]) => t), ['Finding the saved set', 'Changing the set', 'Keeping the set as it was in its Backup folder', 'Saving the set', 'Opening it in Live', 'Done']);
  assert.ok(steps.every(([, f], i) => i === 0 || f > steps[i - 1][1]), 'always further along');
  assert.equal(steps.at(-1)![1], 1);
});

test('Session Builder\'s progress bar: shown in the state while a job runs, gone when it ends (or fails)', async () => {
  const { controller, id, done } = await setup();
  try {
    let seen: unknown = null;
    controller.changeSet = async (_open, _songs, change, _track, step) => {
      step?.('Changing the set', 0.3);
      seen = controller.snapshot().builderProgress;
      return { report: { change, clipsMoved: 0, clipsRemoved: 0, locatorsRemoved: [], pointsAdded: 0, pointsRemoved: 0, starts: [] } };
    };
    await controller.changeSession(id('Second'), 'gapMore');
    assert.deepEqual(seen, { title: 'The gap before "Second" is a bar longer', step: 'Changing the set', fraction: 0.3 });
    assert.equal(controller.snapshot().builderProgress, null);
    controller.changeSet = async () => { throw new Error('nope'); };
    await assert.rejects(controller.changeSession(id('Second'), 'gapMore'), /nope/);
    assert.equal(controller.snapshot().builderProgress, null, 'cleared when it fails too');
  } finally {
    done();
  }
});

test('a set on the Desktop is found though Spotlight leaves it out, and a folder macOS keeps shut is named', async () => {
  // Spotlight doesn't list what macOS doesn't let Ablecon read (Jeremy, after installing a new version):
  // looking in the folder itself is what makes macOS ask.
  const { savedSets, setSavedSetFolders } = await import('../src/arrange.ts');
  const home = process.env.HOME;
  const mac = await mkdtemp(path.join(os.tmpdir(), 'ablecon-home-'));
  const folder = path.join(mac, 'Desktop', 'Christmas Eve Project');
  const file = path.join(folder, 'Christmas Eve.als');
  await mkdir(folder, { recursive: true });
  await writeFile(file, gzipSync(savedSet()));
  const mine = async (denied: string[]) => (await savedSets(denied)).filter((f) => f.startsWith(mac)); // not this Mac's own sets
  process.env.HOME = mac;
  setSavedSetFolders(async () => []);
  try {
    assert.deepEqual(await findSavedSet(openSet(), { files: mine }), { file });
    await chmod(path.join(mac, 'Desktop'), 0);
    const r = await findSavedSet(openSet(), { files: mine }) as { error: string };
    assert.match(r.error, /macOS isn't letting Ablecon look in "Desktop".*Files & Folders/);
    await chmod(path.join(mac, 'Desktop'), 0o755);
    await chmod(file, 0);
    assert.match((await findSavedSet(openSet(), { files: mine }) as { error: string }).error, /look in "Christmas Eve Project"/);
  } finally {
    await chmod(path.join(mac, 'Desktop'), 0o755);
    await chmod(file, 0o644);
    process.env.HOME = home;
  }
});

test('a set saved in Live, or Live started, while Ablecon works: nothing is written', async () => {
  const { dir, file } = await project();
  const before = await readFile(file);
  const mine = { files: async () => [file], open: async () => {} };
  await assert.rejects(separateOpenSet(openSet(), 200, { ...mine, playing: () => true }), /Live started playing meanwhile, so nothing was changed/);
  assert.deepEqual(await readFile(file), before);
  const saved = gzipSync(savedSet().replace('c3', 'saved in Live'));
  await assert.rejects(separateOpenSet(openSet(), 200, { ...mine, step: (t) => { if (t === 'Saving the set') writeFileSync(file, saved); } }), /saved in Live meanwhile, so nothing was changed/);
  assert.deepEqual(await readFile(file), saved, "Jeremy's save stays");
  assert.deepEqual((await readdir(dir)).filter((f) => f.endsWith('tmp')), []);
});

test("if Live doesn't open the changed set, the change is still known (and can be undone)", async () => {
  const { controller, id, done } = await setup();
  try {
    const { file } = await project();
    const notices: string[] = [];
    controller.on('notice', (n) => notices.push(n.text));
    controller.sectionSet = async (_open, edit) => {
      const r = await separateOpenSet(openSet(), 200, { files: async () => [file], open: async () => { throw new Error('no Live'); } });
      return { ...r, report: { edit, length: 0, clipsCut: 0, clipsAdded: 0, clipsRemoved: 0, locatorsAdded: [], locatorsRemoved: [], pointsAdded: 0 } };
    };
    await controller.changeSection(id('First'), 'remove', 1);
    assert.equal(controller.snapshot().rows.find((r) => r.name === 'First')!.removed.length, 1);
    assert.ok(controller.lastSetChange);
    // Tried again while Live still shows the old set: never "save it", which would undo the change.
    controller.sectionSet = async () => { throw new Error('The saved set isn\'t the same as the one open in Live (x). Save the set in Live (⌘S) and try again.'); };
    await assert.rejects(controller.changeSection(id('First'), 'remove', 0), /Open .*Sunday.* again first \(don't save the one that's open now\)/);
    assert.ok(notices.some((t) => /Live didn't open it again\. Open .*Sunday.* yourself, and don't save the one that's open now/.test(t)), notices.join(' | '));
  } finally { done(); }
});

test('two copies of the open set just alike: Ablecon asks for a save rather than change the wrong one', async () => {
  const { dir, file } = await project();
  const copy = path.join(dir, 'Copy of Sunday.als');
  await writeFile(copy, await readFile(file));
  const files = async () => [file, copy, file];
  const day = Date.now() / 1000 - 86400;
  await utimes(file, day, day);
  await utimes(copy, day + 60, day + 60);
  assert.match((await findSavedSet(openSet(), { files }) as { error: string }).error, /saved in 2 places, all just alike .*Save the set in Live/);
  await utimes(file, day + 86400, day + 86400); // saved in Live just now
  assert.deepEqual(await findSavedSet(openSet(), { files }), { file });
});

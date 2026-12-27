// Song keys from Shepherd (src/shepherd.ts and the controller): matching a Live set to a service
// plan, working out each song's key change, and keeping up with Shepherd, against a stand-in
// Shepherd that answers like its Integration API (/api/v1, Bearer shp_… keys, scope services:read).

import type { HandKey, SetlistFile } from '../src/types.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  decideKey, keyHint, markerNamesRecording, newTranspose, normTitle, parseKey, pickPlan, sameSong, semitonesBetween, ShepherdClient, ShepherdSync,
  type PlanMatch, type ShepherdPlan,
} from '../src/shepherd.ts';
import { LiveClient } from '../src/liveClient.ts';
import { Controller } from '../src/controller.ts';
import { FakeLive, demoSet } from './fakeLive.ts';

// ---- the logic -----------------------------------------------------------------------------

test("song titles match however they're written", () => {
  assert.equal(normTitle("You've Already Won (Ab)"), 'youve already won');
  assert.ok(sameSong('You’ve Already Won', "you've already won"));
  assert.ok(sameSong('Son Of Suffering', 'Son of Suffering (B)'));
  assert.ok(sameSong('Promises', 'Promises (Live)'), 'one title starts the other');
  assert.ok(sameSong('Rock & Roll', 'Rock and Roll'));
  assert.ok(!sameSong('Promises', 'Promised Land'));
  assert.ok(!sameSong('Won', 'Won Again'), 'too short to count as a start');
  assert.ok(!sameSong('', ''));
});

test("Shepherd's keys are read, and the key change is the shortest way there", () => {
  assert.deepEqual(parseKey('Bb'), { pitch: 10, minor: false });
  assert.deepEqual(parseKey('F#m'), { pitch: 6, minor: true });
  assert.deepEqual(parseKey('C# minor'), { pitch: 1, minor: true });
  assert.equal(parseKey(''), null);
  assert.equal(parseKey('H'), null);
  assert.equal(parseKey(null), null);
  const k = (t: string) => parseKey(t)!;
  assert.equal(semitonesBetween(k('B'), k('Bb')), -1);
  assert.equal(semitonesBetween(k('G'), k('A')), 2);
  assert.equal(semitonesBetween(k('A'), k('G')), -2);
  assert.equal(semitonesBetween(k('C'), k('F')), 5);
  assert.equal(semitonesBetween(k('C'), k('F#')), -6, 'a tritone goes down');
  assert.equal(semitonesBetween(k('C'), k('G')), -5);
  assert.equal(semitonesBetween(k('Em'), k('F#m')), 2);
  assert.equal(semitonesBetween(k('Em'), k('G')), 0, 'E minor is G major');
  assert.equal(semitonesBetween(k('D'), k('Cm')), 1, 'C minor is Eb major');
});

const plan = (id: string, startsAt: string, songs: Array<[string, string | null]>, over: Partial<ShepherdPlan> = {}): ShepherdPlan => ({
  id, title: null, serviceType: 'Sunday Morning', startsAt, updatedAt: '2026-11-29T05:32:24Z', songs: songs.map(([title, key]) => ({ title, key })), ...over,
});

const now = new Date('2026-11-27T12:00:00Z'); // a Friday
const thisSunday = plan('p1', '2026-11-29T13:00:00Z', [['Battle Belongs', 'Bb'], ["You've Already Won", 'Ab'], ['Promises', 'B']]);
const nextSunday = plan('p2', '2026-12-06T13:00:00Z', [['Battle Belongs', 'B'], ['Goodness Of God', 'A']]);
const lastSunday = plan('p0', '2026-11-22T13:00:00Z', [['Battle Belongs', 'C'], ['Promises', 'A'], ["You've Already Won", 'A']]);
const set = [{ id: 's1', name: 'Battle Belongs' }, { id: 's2', name: "You've Already Won" }, { id: 's3', name: 'Promises' }];

test('the plan for a Live set is the one with its songs, the nearest one on a tie (upcoming first)', () => {
  const m = pickPlan([nextSunday, lastSunday, thisSunday], set, now)!;
  assert.equal(m.plan.id, 'p1', 'this Sunday: same songs as last Sunday, but upcoming');
  assert.deepEqual([...m.matches].map(([id, s]) => [id, s.key]), [['s1', 'Bb'], ['s2', 'Ab'], ['s3', 'B']]);
  assert.deepEqual(m.notInSet, []);
  const twoOnly = pickPlan([nextSunday, thisSunday], [set[0], { id: 's9', name: 'Goodness of God' }], now)!;
  assert.equal(twoOnly.plan.id, 'p2', 'the plan with more of the songs wins, even further away');
  assert.deepEqual(twoOnly.notInSet, []);
  assert.equal(pickPlan([nextSunday], [set[0], set[2]], now), null, 'one song in common is not enough');
  assert.equal(pickPlan([nextSunday], [set[0]], now)!.plan.id, 'p2', "a one-song set: that song's plan");
  assert.equal(pickPlan([thisSunday], [], now), null);
  const extra = pickPlan([plan('p3', '2026-11-29T13:00:00Z', [['Battle Belongs', 'Bb'], ['Promises', 'B'], ['Doxology', 'G']])], set, now)!;
  assert.deepEqual(extra.notInSet, ['Doxology'], 'plan songs the set lacks are listed');
});

test("each song's key: the marker's, moved by the difference when Shepherd has another", () => {
  const k = (t: string) => parseKey(t);
  const go = (marker: string | null, shepherd: string | null, hand: HandKey | null = null) => {
    const d = decideKey(k(marker!), hand, shepherd);
    return d.do === 'move' ? d.semitones : d.why;
  };
  assert.equal(go('Db', 'Db'), 'same');
  assert.equal(go('Db', 'C'), -1);
  assert.equal(go('D', 'B'), -3);
  assert.equal(go('F#', 'Gb'), 'same', 'the same key, written differently');
  assert.equal(go('B-Db', 'B'), 'same', 'a song that changes key counts by the key it starts in');
  assert.equal(go('B-Db', 'C'), 1);
  assert.equal(go('A', 'Am'), 'same', 'the m left out on one side');
  assert.equal(go('Em', 'G'), 'same', 'relative keys');
  assert.equal(go('A', 'Bm'), 'major-minor', 'could be +2 or +5: not guessed');
  assert.equal(go(null, 'Bb'), 'no-marker-key', 'nothing to count from: not guessed');
  assert.equal(go('A', null), 'no-key');
  assert.equal(go('A', 'H#'), 'no-key');
  assert.equal(go('A', 'Bb', { key: 'Bb', to: 'A' }), 'by-hand', 'chosen by hand while Shepherd said Bb: stays');
  assert.equal(go('A', 'B', { key: 'Bb', to: 'A' }), 2, "Shepherd's key changed since: it wins again");
  assert.equal(go('G', 'Bb', { key: 'Bb', to: 'A' }), 3, 'not the key chosen by hand (another version of the set)');
});

test('stems move from where they are, by the octave nearest the recording', () => {
  assert.equal(newTranspose(-1, -1), -2);
  assert.equal(newTranspose(0, 2), 2);
  assert.equal(newTranspose(-5, -3), 4, 'not -8');
  assert.equal(newTranspose(5, 5), -2, 'not +10');
  assert.equal(newTranspose(0, -6), -6);
});

test('a marker a version before 1.24.0 left behind is recognised, and only then', () => {
  const old = { key: 'Bb', from: 'B', semitones: -1 };
  assert.equal(markerNamesRecording(parseKey('B'), -1, old), -1, 'the clips were moved, the marker not');
  assert.equal(markerNamesRecording(parseKey('Bb'), -1, old), 0, 'the marker is right');
  assert.equal(markerNamesRecording(parseKey('B'), 0, old), 0, 'the clips were never moved');
  assert.equal(markerNamesRecording(parseKey('B'), -1, undefined), 0);
});

// ---- a stand-in Shepherd -----------------------------------------------------------------------

const GOOD_KEY = 'shp_test_good_key_0001';
const NO_SCOPE_KEY = 'shp_test_no_scope_0002';

interface FakePlan {
  id: string;
  starts_at: string;
  updated_at: string;
  title: string | null;
  items: Array<{ kind: string; title: string; key: string | null; song: { title: string; key: string | null } | null }>;
}

async function fakeShepherd(plans: FakePlan[]) {
  const calls: string[] = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    calls.push(`${url.pathname}${url.search}`);
    const json = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    const auth = req.headers.authorization;
    if (auth !== `Bearer ${GOOD_KEY}` && auth !== `Bearer ${NO_SCOPE_KEY}`) return json(401, { error: 'Unauthorized' });
    if (url.pathname === '/api/v1/ping') return json(200, { api_version: 1, app: 'Ablecon', ok: true, scopes: auth.includes('no_scope') ? ['calendar:read'] : ['services:read'] });
    if (auth.includes('no_scope')) return json(403, { error: 'This key does not have services:read' });
    if (url.pathname === '/api/v1/services/plans') {
      const brief = plans.map(({ items: _items, ...p }) => ({ ...p, service_type: { id: 'st1', name: 'Sunday Morning' } }));
      return json(200, { from: url.searchParams.get('from'), to: url.searchParams.get('to'), plans: brief });
    }
    const m = /^\/api\/v1\/services\/plans\/([^/]+)$/.exec(url.pathname);
    const p = m && plans.find((x) => x.id === m[1]);
    if (p) return json(200, { ...p, service_type: { id: 'st1', name: 'Sunday Morning' } });
    return json(404, { error: 'Not found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, calls, plans, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const songItem = (title: string, key: string | null) => ({ kind: 'song', title, key, song: { title, key } });
const header = (title: string) => ({ kind: 'header', title, key: null, song: null });

test('the client reads plans and their songs with the key for that service', async () => {
  const shep = await fakeShepherd([
    { id: 'p1', title: 'Genesis 46-47', starts_at: '2026-11-29T13:00:00Z', updated_at: 'u1', items: [header('WORSHIP'), songItem('Battle Belongs', 'Bb'), { kind: 'item', title: 'Announcements', key: null, song: null }] },
  ]);
  try {
    const client = new ShepherdClient(GOOD_KEY, shep.url);
    assert.deepEqual(await client.ping(), { api_version: 1, app: 'Ablecon', ok: true, scopes: ['services:read'] });
    const list = await client.plans(now);
    assert.deepEqual(list, [{ id: 'p1', title: 'Genesis 46-47', serviceType: 'Sunday Morning', startsAt: '2026-11-29T13:00:00Z', updatedAt: 'u1' }]);
    assert.ok(shep.calls.includes('/api/v1/services/plans?from=2026-11-24&to=2027-01-22'), shep.calls.join(' '));
    assert.deepEqual((await client.plan('p1')).songs, [{ title: 'Battle Belongs', key: 'Bb' }], 'only songs, not headers or items');
    await assert.rejects(new ShepherdClient('shp_wrong', shep.url).plans(), /doesn't accept this key/);
    await assert.rejects(new ShepherdClient(NO_SCOPE_KEY, shep.url).plans(), /services:read/);
    await assert.rejects(new ShepherdClient(GOOD_KEY, 'http://127.0.0.1:1').ping(), /Can't reach Shepherd/);
  } finally {
    await shep.close();
  }
});

test('the key is checked, kept only on this Mac (owner-only file), and never shown whole', async () => {
  const shep = await fakeShepherd([]);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ablecon-shepherd-'));
  const keyFile = path.join(dir, 'shepherd.json');
  let statusChanges = 0;
  const sync = new ShepherdSync({ keyFile, baseUrl: shep.url, songs: () => [], onMatch: () => {}, onStatus: () => statusChanges++ });
  try {
    await sync.start();
    assert.equal(sync.status.state, 'off');
    await assert.rejects(sync.setKey('shp_wrong'), /doesn't accept this key/);
    await assert.rejects(sync.setKey(NO_SCOPE_KEY), /services:read/);
    assert.equal(sync.status.configured, false, 'a refused key is not saved');
    await sync.setKey(`  ${GOOD_KEY} `);
    assert.deepEqual(JSON.parse(await readFile(keyFile, 'utf8')), { apiKey: GOOD_KEY });
    assert.equal((await stat(keyFile)).mode & 0o777, 0o600);
    assert.equal(sync.status.keyHint, 'shp_test…');
    assert.equal(keyHint(GOOD_KEY), 'shp_test…');
    assert.equal(sync.status.state, 'no-plan');
    assert.ok(!JSON.stringify(sync.status).includes(GOOD_KEY), 'the status never carries the key');

    const again = new ShepherdSync({ keyFile, baseUrl: shep.url, songs: () => [], onMatch: () => {}, onStatus: () => {} });
    await again.start();
    assert.equal(again.status.configured, true, 'remembered after a restart');
    again.stop();

    await sync.setKey(null);
    assert.deepEqual(JSON.parse(await readFile(keyFile, 'utf8')), {});
    assert.equal(sync.status.state, 'off');
    assert.ok(statusChanges > 0);
  } finally {
    sync.stop();
    await shep.close();
  }
});

test('plans are read in full only when they changed; the match follows the Live set', async () => {
  const shep = await fakeShepherd([
    { id: 'p1', title: null, starts_at: '2026-11-29T13:00:00Z', updated_at: 'u1', items: [songItem('Battle Belongs', 'Bb'), songItem('Promises', 'B')] },
    { id: 'p2', title: null, starts_at: '2026-12-06T13:00:00Z', updated_at: 'u1', items: [songItem('Goodness Of God', 'A'), songItem('Way Maker', 'E')] },
  ]);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ablecon-shepherd-'));
  let songs = [{ id: 'a', name: 'Battle Belongs' }, { id: 'b', name: 'Promises' }];
  const matches: Array<PlanMatch | null> = [];
  const sync = new ShepherdSync({ keyFile: path.join(dir, 's.json'), envKey: GOOD_KEY, baseUrl: shep.url, songs: () => songs, onMatch: (m) => matches.push(m), onStatus: () => {}, now: () => now });
  try {
    await sync.start();
    assert.equal(sync.match?.plan.id, 'p1');
    assert.equal(sync.status.state, 'ok');
    assert.deepEqual(sync.status.plan, { title: null, serviceType: 'Sunday Morning', startsAt: '2026-11-29T13:00:00Z', matched: 2, songs: 2, notInSet: [] });
    const full = () => shep.calls.filter((c) => /plans\/p/.test(c)).length;
    assert.equal(full(), 2);
    await sync.refresh();
    assert.equal(full(), 2, 'nothing changed: only the list was read');
    shep.plans[0].updated_at = 'u2';
    shep.plans[0].items[0].song!.key = 'B';
    await sync.refresh();
    assert.equal(full(), 3, 'the changed plan was read again');
    assert.equal(sync.match?.matches.get('a')?.key, 'B');

    songs = [{ id: 'c', name: 'Goodness of God' }, { id: 'd', name: 'Way Maker' }];
    await sync.rematch();
    assert.equal(sync.match?.plan.id, 'p2', 'another Live set: its plan');
    songs = [{ id: 'e', name: 'Something Else' }, { id: 'f', name: 'Another' }];
    await sync.rematch();
    assert.equal(sync.match, null);
    assert.equal(sync.status.state, 'no-plan');
    assert.equal(matches.at(-1), null, 'the controller is told there is no plan');
  } finally {
    sync.stop();
    await shep.close();
  }
});

test("Shepherd being away is shown, and the last plan's keys stay", async () => {
  const shep = await fakeShepherd([{ id: 'p1', title: null, starts_at: '2026-11-29T13:00:00Z', updated_at: 'u1', items: [songItem('Battle Belongs', 'Bb'), songItem('Promises', 'B')] }]);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ablecon-shepherd-'));
  const sync = new ShepherdSync({ keyFile: path.join(dir, 's.json'), envKey: GOOD_KEY, baseUrl: shep.url, songs: () => [{ id: 'a', name: 'Battle Belongs' }, { id: 'b', name: 'Promises' }], onMatch: () => {}, onStatus: () => {}, now: () => now });
  await sync.start();
  await shep.close();
  await assert.rejects(sync.refresh(), /Can't reach Shepherd/);
  assert.equal(sync.status.state, 'error');
  assert.match(sync.status.message!, /Can't reach Shepherd/);
  assert.equal(sync.match?.plan.id, 'p1', 'the plan read before is still used');
  sync.stop();
});

// ---- the controller against the fake Live ----------------------------------------------------

/** Two songs of stems, with markers in keys. `pitch`: each song's Transpose in Live. */
function stemSet(pitch: [number, number] = [0, 0]) {
  const live = demoSet();
  live.cues[0].name = '*First (G)';
  live.cues[4].name = '*Second (Bb)';
  live.tracks = live.tracks.slice(0, 2); // no Pitch devices, like the church's sets
  live.tracks[1].clips[0].pitch = pitch[0];
  live.tracks[1].clips[1].pitch = pitch[1];
  return live;
}

async function setup(live = stemSet(), dir?: string) {
  const fake = new FakeLive(live);
  const port = await fake.start();
  const client = new LiveClient({ port, timeoutMs: 500, heartbeatMs: 60_000 });
  dir ??= await mkdtemp(path.join(os.tmpdir(), 'ablecon-shepherd-keys-'));
  const controller = new Controller(client, path.join(dir, 's.json'));
  controller.scanSettleMs = 5;
  await controller.init();
  await client.start();
  const until = async (check: () => boolean, ms = 3000) => {
    const end = Date.now() + ms;
    while (!check()) {
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  await until(() => controller.songs.length === 2);
  await controller.refresh();
  const ids = Object.fromEntries(controller.songs.map((s) => [s.name, s.id]));
  const match = (first: string | null, second: string | null): PlanMatch => {
    const p = plan('p1', '2026-11-29T13:00:00Z', [['First', first], ['Second', second], ['Doxology', 'G']], { title: 'Genesis 46-47' });
    return pickPlan([p], controller.songs.map((s) => ({ id: s.id, name: s.name })), now)!;
  };
  const row = (name: string) => controller.snapshot().rows.find((r) => r.name === name)!;
  const notices: string[] = [];
  controller.on('notice', (n) => notices.push(n.text));
  /** What the set in Live says: each song's marker and its stem's Transpose. */
  const inLive = () => [0, 1].map((i) => `${fake.set.cues[i * 4].name} ${fake.set.tracks[1].clips[i].pitch}`);
  const applies = () => fake.calls.filter((c) => c.method === 'apply').length;
  return { fake, controller, until, ids, match, row, notices, inLive, applies, dir, done: () => { client.stop(); fake.close(); } };
}

test("Shepherd's key is another: the song moves from where it is, and its marker says the new key", async () => {
  // Second was built 3 down, in the Bb its marker says.
  const { controller, fake, match, row, inLive, notices, applies, done } = await setup(stemSet([0, -3]));
  try {
    await controller.applyShepherd(match('G', 'Bb'));
    assert.equal(applies(), 0, 'both as Shepherd has them: nothing touched');
    assert.deepEqual(row('Second').shepherdKey, { key: 'Bb', set: true, moved: false, why: null, plan: 'Sunday Morning: Genesis 46-47' });

    await controller.applyShepherd(match('A', 'B'));
    assert.deepEqual(inLive(), ['*First (A) 2', '*Second (B) -2'], 'at once, both songs, without being cued');
    assert.equal(fake.set.tracks[0].clips[0].pitch, 0, 'never the click');
    assert.equal(row('First').originalKey, 'A');
    assert.equal(row('First').playedKey, 'A');
    assert.equal(row('First').semitones, null, 'done: nothing left to remember');
    assert.deepEqual(['First', 'Second'].map((n) => row(n).shepherdKey!.moved), [true, true], 'changed for Shepherd: tagged');
    assert.ok(notices.some((n) => n === 'Keys from Shepherd: First G → A, Second Bb → B. Save the set in Live to keep them.'), notices.join(' | '));

    // Asked every minute, read again, cued: never moved twice.
    const before = applies();
    await controller.applyShepherd(match('A', 'B'));
    await controller.refresh();
    await controller.applyShepherd(match('A', 'B'));
    await controller.cue(controller.songs[1].id);
    assert.deepEqual(inLive(), ['*First (A) 2', '*Second (B) -2']);
    assert.equal(applies(), before);

    await controller.applyShepherd(null);
    assert.equal(row('First').shepherdKey, null, 'no plan: no Shepherd tags');
    assert.deepEqual(inLive(), ['*First (A) 2', '*Second (B) -2'], 'keys stay as they were');
  } finally {
    done();
  }
});

test('the set carries its own keys: copied to another computer, or opened again unsaved, it comes out right', async () => {
  const a = await setup(stemSet([0, -3]));
  await a.controller.applyShepherd(a.match('A', 'B'));
  a.done();
  // Saved, and opened on a computer that has never seen it.
  const b = await setup(structuredClone(a.fake.set));
  await b.controller.applyShepherd(b.match('A', 'B'));
  assert.deepEqual(b.inLive(), ['*First (A) 2', '*Second (B) -2']);
  assert.equal(b.applies(), 0, 'nothing to do there');
  b.done();
  // Not saved: Live opens it as it was, on the first computer.
  // The set as saved, opened again on the first computer: right, so no longer marked as changed (1.27.1).
  const d = await setup(structuredClone(a.fake.set), a.dir);
  await d.controller.applyShepherd(d.match('A', 'B'));
  assert.equal(d.applies(), 0);
  assert.deepEqual([d.row('First').shepherdKey!.set, d.row('First').shepherdKey!.moved], [true, false]);
  // Opened again while Ablecon stays on: the same, until Shepherd has another key.
  await d.controller.applyShepherd(d.match('Bb', 'B'));
  assert.deepEqual(['First', 'Second'].map((n) => d.row(n).shepherdKey!.moved), [true, false], 'only the one just changed');
  (d.controller as unknown as { live: { emit(e: string, up: boolean): void } }).live.emit('connection', true);
  await d.controller.applyShepherd(d.match('Bb', 'B'));
  assert.deepEqual([d.row('First').originalKey, d.row('First').shepherdKey!.moved], ['Bb', false]);
  d.done();
  const c = await setup(stemSet([0, -3]), a.dir);
  await c.controller.applyShepherd(c.match('A', 'B'));
  assert.deepEqual(c.inLive(), ['*First (A) 2', '*Second (B) -2'], 'moved again, once');
  c.done();
});

test('a key changed by hand moves the marker too, and stays until Shepherd changes', async () => {
  const { controller, ids, match, row, inLive, done } = await setup(stemSet([0, -3]));
  try {
    await controller.applyShepherd(match('G', 'Bb'));
    await controller.setKey(ids.Second, -5);
    assert.equal(`${row('Second').originalKey} → ${row('Second').playedKey}`, 'Bb → Ab', 'counted from where the song is');
    await controller.applyShepherd(match('G', 'Bb'));
    assert.deepEqual(inLive(), ['*First (G) 0', '*Second (Bb) -3'], 'waits to be applied, and Shepherd leaves it');
    await controller.applyKeyNow(ids.Second);
    assert.deepEqual(inLive(), ['*First (G) 0', '*Second (Ab) -5']);
    await controller.applyShepherd(match('G', 'Bb'), true);
    assert.deepEqual(inLive(), ['*First (G) 0', '*Second (Ab) -5'], 'a change by hand stays');
    assert.deepEqual([row('Second').shepherdKey!.set, row('Second').shepherdKey!.moved, row('Second').shepherdKey!.why], [false, false, 'by-hand']);
    assert.equal(row('First').shepherdKey!.moved, false, 'right already: no tag');
    await controller.applyShepherd(match('G', 'B'));
    assert.deepEqual(inLive(), ['*First (G) 0', '*Second (B) -2'], "Shepherd's key changed: it wins again");

    // Back where it is: no change waiting.
    await controller.setKey(ids.First, 1);
    await controller.setKey(ids.First, 0);
    assert.equal(row('First').semitones, null);
  } finally {
    done();
  }
});

test('a key stepped up and back before Shepherd is connected is no change by hand; a real one is kept', async () => {
  const { controller, ids, match, inLive, done } = await setup();
  try {
    await controller.setKey(ids.First, 1);
    await controller.setKey(ids.First, 0);
    await controller.setKey(ids.Second, 1);
    await controller.applyKeyNow(ids.Second);
    await controller.applyShepherd(match('A', 'C'));
    assert.deepEqual(inLive(), ['*First (A) 2', '*Second (B) 1'], 'First gets Shepherd\'s key, Second keeps the one chosen by hand');
    await controller.applyShepherd(match('A', 'Db'));
    assert.deepEqual(inLive(), ['*First (A) 2', '*Second (Db) 3'], 'until Shepherd changes');
  } finally {
    done();
  }
});

test('nothing is guessed: no key in the marker, or major against minor, leaves the song alone', async () => {
  const live = stemSet();
  live.cues[0].name = '*First';
  const { controller, match, row, inLive, applies, done } = await setup(live);
  try {
    await controller.applyShepherd(match('A', 'Cm'));
    assert.deepEqual(inLive(), ['*First 0', '*Second (Bb) 0']);
    assert.equal(applies(), 0);
    assert.equal(row('First').shepherdKey!.why, 'no-marker-key');
    assert.equal(row('Second').shepherdKey!.why, 'major-minor');
  } finally {
    done();
  }
});

test('a song that changes key keeps both keys in its marker', async () => {
  const live = stemSet([0, -3]);
  live.cues[4].name = '*Second (B-Db)';
  const { controller, match, row, inLive, done } = await setup(live);
  try {
    assert.equal(row('Second').originalKey, 'B-Db');
    await controller.applyShepherd(match('G', 'C'));
    assert.deepEqual(inLive(), ['*First (G) 0', '*Second (C-D) -2']);
    assert.equal(row('Second').originalKey, 'C-D');
  } finally {
    done();
  }
});

test("Shepherd's keys wait while Live plays and during Oh CRAP!, and are set when Live stops", async () => {
  const { fake, controller, until, match, row, inLive, applies, done } = await setup();
  try {
    fake.set.playing = true;
    fake.pushPosition();
    await until(() => controller.position.playing);
    await controller.applyShepherd(match('A', 'C'));
    assert.equal(applies(), 0, 'nothing while Live plays');
    assert.equal(row('First').shepherdKey!.why, 'waiting');
    controller.panicPhase = 'stopped';
    fake.set.playing = false;
    fake.pushPosition();
    await until(() => !controller.position.playing);
    await controller.applyShepherd(match('A', 'C'));
    assert.equal(applies(), 0, 'nor while Oh CRAP! has it stopped');
    controller.panicPhase = 'idle';
    fake.set.playing = true;
    fake.pushPosition();
    await until(() => controller.position.playing);
    fake.set.playing = false;
    fake.pushPosition();
    await until(() => inLive().join() === '*First (A) 2,*Second (C) 2');
  } finally {
    done();
  }
});

test('all or nothing: if a clip or the marker can\'t be changed, the song stays as it was', async () => {
  const live = stemSet();
  live.tracks[1].clips.push({ index: 2, name: 'Keys 1b', start: 20, end: 30, isAudio: true, warping: true, pitch: 0 });
  const { fake, controller, match, row, inLive, notices, applies, done } = await setup(live);
  try {
    fake.failClip = 2;
    await controller.applyShepherd(match('A', 'Bb'));
    assert.deepEqual(inLive(), ['*First (G) 0', '*Second (Bb) 0'], 'the clip that had moved and the marker are back');
    assert.equal(row('First').semitones, null);
    assert.equal(row('First').shepherdKey!.why, 'failed');
    assert.ok(notices.some((n) => /The key of "First" couldn't be changed: Live said no/.test(n)), notices.join(' | '));
    const tried = applies();
    await controller.applyShepherd(match('A', 'Bb'));
    assert.equal(applies(), tried, 'not tried again every minute');
    fake.failClip = null;
    await controller.applyShepherd(match('A', 'Bb'), true);
    assert.deepEqual(inLive(), ['*First (A) 2', '*Second (Bb) 0'], 'Check Shepherd For Keys tries again');

    fake.noMarkers = true; // the Remote Script from before 1.8.0
    await controller.applyShepherd(match('G', 'Bb'));
    assert.deepEqual(inLive(), ['*First (A) 2', '*Second (Bb) 0'], 'no clip is moved when the marker can\'t follow');
    assert.ok(notices.some((n) => /Remote Script in Live is older/.test(n)));
  } finally {
    done();
  }
});

test("a song whose stems aren't warped isn't said to have moved; it moves once they all are", async () => {
  const set = stemSet([0, -3]);
  set.tracks[1].clips[0].warping = false;
  set.tracks.push({ ...structuredClone(set.tracks[1]), index: 2, name: 'Bass' });
  const { controller, fake, match, row, inLive, notices, applies, done } = await setup(set);
  try {
    await controller.applyShepherd(match('A', 'Bb'));
    const r = row('First');
    assert.deepEqual([r.originalKey, r.playedKey, r.semitones, r.liveTranspose], ['G', 'G', null, null], 'shown as it is');
    assert.deepEqual([r.shepherdKey!.set, r.shepherdKey!.moved, r.shepherdKey!.why], [false, false, 'stuck']);
    assert.deepEqual([r.key!.stuck, r.key!.unwarped], [true, ['Keys', 'Bass']]);
    assert.ok(!notices.some((n) => /Keys from Shepherd/.test(n)), 'nothing was changed, so nothing is said to be');

    // Asked every minute: nothing is sent. With one of the two warped it still waits, or the other would stay behind.
    fake.set.tracks[1].clips[0].warping = true;
    await controller.applyShepherd(match('A', 'Bb'));
    assert.equal(applies(), 0);
    assert.equal(row('First').shepherdKey!.why, 'stuck');

    fake.set.tracks[2].clips[0].warping = true;
    await controller.applyShepherd(match('A', 'Bb'));
    assert.deepEqual(inLive(), ['*First (A) 2', '*Second (Bb) -3']);
    assert.equal(fake.set.tracks[2].clips[0].pitch, 2);
    assert.deepEqual([row('First').shepherdKey!.moved, row('First').key!.stuck], [true, false]);
  } finally {
    done();
  }
});

test("a key chosen by hand for a song that isn't warped waits; it isn't taken as done", async () => {
  const set = stemSet([0, -3]);
  set.tracks[1].clips[0].warping = false;
  const { controller, fake, ids, row, inLive, done } = await setup(set);
  try {
    await controller.setKey(ids.First, 2);
    await controller.applyKeyNow(ids.First);
    assert.deepEqual([row('First').semitones, row('First').key!.stuck], [2, true]);
    fake.set.tracks[1].clips[0].warping = true;
    await controller.applyKeyNow(ids.First);
    assert.deepEqual([inLive()[0], row('First').semitones, row('First').key!.stuck], ['*First (A) 2', null, false]);
  } finally {
    done();
  }
});

test('clips set apart from the others stay apart when a song moves', async () => {
  const live = stemSet([-1, 0]);
  live.tracks[1].clips.push({ index: 2, name: 'Keys 1b', start: 20, end: 30, isAudio: true, warping: true, pitch: 1 });
  live.tracks[1].clips.push({ index: 3, name: 'Keys 1c', start: 30, end: 32, isAudio: true, warping: true, pitch: -1 });
  const { fake, controller, match, done } = await setup(live);
  try {
    await controller.applyShepherd(match('F#', 'Bb'));
    assert.deepEqual([0, 2, 3].map((i) => fake.set.tracks[1].clips.find((c) => c.index === i)!.pitch), [-2, 0, -2]);
  } finally {
    done();
  }
});

test('with Pitch devices, the cued song sets them and a song moved by Shepherd keeps its change', async () => {
  const live = demoSet();
  live.cues[0].name = '*First (G)';
  live.cues[4].name = '*Second (Bb)';
  const { fake, controller, ids, match, inLive, done } = await setup(live);
  try {
    const device = () => fake.set.tracks[2].pitchDevices[0].params[1].value;
    await controller.cue(ids.First);
    await controller.applyShepherd(match('A', 'C'));
    assert.deepEqual(inLive(), ['*First (A) 2', '*Second (C) 2']);
    await controller.applyShepherd(match('A', 'B'));
    assert.deepEqual(inLive(), ['*First (A) 2', '*Second (B) 1']);
    assert.equal(device(), 2, 'the cued song\'s');
    await controller.cue(ids.Second);
    assert.equal(device(), 1);
    await controller.cue(ids.First);
    assert.equal(device(), 2);
    assert.deepEqual(inLive(), ['*First (A) 2', '*Second (B) 1'], 'cueing moves no clip or marker again');
  } finally {
    done();
  }
});

test('coming from 1.23.0: old key changes let go, clips left alone, a marker left behind put right', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ablecon-shepherd-old-'));
  await writeFile(path.join(dir, 's.json'), JSON.stringify({ version: 2, settings: {}, sets: [{ songIds: ['first', 'second'], lastUsed: '2026-12-20T00:00:00Z' }], songs: {
    // Moved by Ablecon from the recorded key; the marker still names that one.
    first: { name: 'First', tempo: null, semitones: 2, shepherd: { key: 'A', from: 'G', semitones: 2, asked: true } },
    // Christmas Eve's What a Beautiful Name: at -1 in Live and right, but "0" was saved, which would have moved it.
    second: { name: 'Second', tempo: 90, semitones: 0, shepherd: { key: 'Bb', from: 'Bb', semitones: 0 } },
  } }));
  const { controller, match, row, inLive, ids, done } = await setup(stemSet([2, -1]), dir);
  try {
    assert.deepEqual(inLive(), ['*First (A) 2', '*Second (Bb) -1']);
    await controller.applyShepherd(match('A', 'Bb'));
    await controller.cue(ids.Second);
    await controller.cue(ids.First);
    assert.deepEqual(inLive(), ['*First (A) 2', '*Second (Bb) -1'], 'nothing else moves');
    assert.equal(row('Second').tempo, 90, 'the tempo stays');
  } finally {
    done();
  }
});

test('an old marker is put right every time the set is opened, so closing Live without saving never moves a song twice', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ablecon-shepherd-again-'));
  // Here I Am To Worship, 12/27/26: moved from C to B before 1.24.0, the marker still says C.
  const file = () => {
    const live = stemSet([-1, 0]);
    live.cues[0].name = '*First (C)';
    return live;
  };
  await writeFile(path.join(dir, 's.json'), JSON.stringify({ version: 2, settings: {}, sets: [{ songIds: ['first', 'second'], lastUsed: '2026-12-20T00:00:00Z' }], songs: {
    first: { name: 'First', tempo: null, semitones: -1, shepherd: { key: 'B', from: 'C', semitones: -1, asked: true } },
    second: { name: 'Second', tempo: null, semitones: null },
  } }));
  for (let i = 0; i < 3; i++) { // closed without saving each time: the same old file again
    const { controller, match, inLive, done } = await setup(file(), dir);
    try {
      await controller.applyShepherd(match('B', 'Bb'));
      assert.deepEqual(inLive(), ['*First (B) -1', '*Second (Bb) 0'], `opened, time ${i + 1}`);
    } finally {
      done();
    }
  }
  // Opened again while Ablecon stays on, and Shepherd is looked at before the set is read again.
  const { fake, controller, match, inLive, done } = await setup(file(), dir);
  try {
    fake.set.cues[0].name = '*First (C)';
    controller.songs = controller.songs.map((s) => (s.name === 'First' ? { ...s, key: parseKey('C')! } : s));
    controller.liveTransposes.clear();
    await controller.applyShepherd(match('B', 'Bb'));
    assert.deepEqual(inLive(), ['*First (B) -1', '*Second (Bb) 0']);
  } finally {
    done();
  }
});

test('an old note about a song says nothing about another recording of it', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ablecon-shepherd-other-'));
  await writeFile(path.join(dir, 's.json'), JSON.stringify({ version: 2, settings: {}, sets: [], songs: {
    first: { name: 'First', tempo: null, semitones: -1, shepherd: { key: 'B', from: 'C', semitones: -1, asked: true } },
  } }));
  const live = stemSet([0, 0]);
  live.cues[0].name = '*First (Db)'; // this one was recorded in Db
  const a = await setup(live, dir);
  await a.controller.applyShepherd(a.match('C', 'Bb'));
  assert.deepEqual(a.inLive(), ['*First (C) -1', '*Second (Bb) 0']);
  a.done();
  const b = await setup(structuredClone(a.fake.set), dir);
  await b.controller.applyShepherd(b.match('C', 'Bb'));
  assert.deepEqual(b.inLive(), ['*First (C) -1', '*Second (Bb) 0'], 'right already: left alone');
  b.done();
});

test('keys changed by hand are saved with their set', async () => {
  const { parseStore, emptyStore, commit, activeSetlist } = await import('../src/store.ts');
  const entry = { songId: 's1', name: 'Battle Belongs', tempo: null, semitones: 1, applied: 1 };
  const file: SetlistFile = { version: 1, entries: [entry], settings: emptyStore().settings, handKeys: { s1: { key: 'Bb', to: 'C' } } };
  const { store, index } = commit(emptyStore(), -1, file);
  const back = parseStore(JSON.stringify(store));
  assert.deepEqual(activeSetlist(back, index), file);
  const broken = parseStore(JSON.stringify({ ...store, sets: [{ ...store.sets[0], handKeys: { s1: { key: 3 } }, keys: { s1: { semitones: 99 } } }] }));
  assert.equal(broken.sets[0].handKeys, undefined);
  assert.equal(broken.sets[0].keys, undefined);
});

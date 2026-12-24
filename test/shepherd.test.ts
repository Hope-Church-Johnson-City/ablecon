// Song keys from Shepherd (src/shepherd.ts and the controller): matching a Live set to a service
// plan, working out each song's key change, and keeping up with Shepherd, against a stand-in
// Shepherd that answers like its Integration API (/api/v1, Bearer shp_… keys, scope services:read).

import { dropUnasked, emptySetlist } from '../src/setlist.ts';
import type { SetlistFile } from '../src/types.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  decideKey, keyHint, normTitle, parseKey, pickPlan, sameSong, semitonesBetween, ShepherdClient, ShepherdSync,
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

test("each song's key: Shepherd's when it's new, and a change by hand afterwards stays", () => {
  const B = parseKey('B')!;
  const song = (semitones: number | null, mark = null as Parameters<typeof decideKey>[0]['mark'], original = B) => ({ id: 's', original, semitones, mark });
  assert.deepEqual(decideKey(song(null), 'Bb'), { id: 's', do: 'set', semitones: -1, mark: { key: 'Bb', from: 'B', semitones: -1 } });
  assert.deepEqual(decideKey(song(3), 'B'), { id: 's', do: 'set', semitones: 0, mark: { key: 'B', from: 'B', semitones: 0 } }, 'moved earlier: back to its own key');
  assert.deepEqual(decideKey(song(null), 'B'), { id: 's', do: 'set', semitones: null, mark: { key: 'B', from: 'B', semitones: 0 } }, 'nothing to move: left alone');
  const applied = { key: 'Bb', from: 'B', semitones: -1 };
  assert.deepEqual(decideKey(song(-1, applied), 'Bb'), { id: 's', do: 'keep', why: 'same' }, 'already done');
  assert.deepEqual(decideKey(song(1, applied), 'Bb'), { id: 's', do: 'keep', why: 'by-hand' }, 'changed by hand since: stays');
  assert.deepEqual(decideKey(song(1, applied), 'A'), { id: 's', do: 'set', semitones: -2, mark: { key: 'A', from: 'B', semitones: -2 } }, "Shepherd's key changed: it wins again");
  assert.deepEqual(decideKey(song(-1, applied, parseKey('C')!), 'Bb'), { id: 's', do: 'set', semitones: -2, mark: { key: 'Bb', from: 'C', semitones: -2 } },
    'the stems turned out to be in C: worked out again');
  assert.deepEqual(decideKey(song(null, null, null as never), 'Bb'), { id: 's', do: 'keep', why: 'unknown-key' });
  assert.deepEqual(decideKey(song(2), null), { id: 's', do: 'keep', why: 'no-key' });
  assert.deepEqual(decideKey(song(2), 'H#'), { id: 's', do: 'keep', why: 'no-key' });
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

async function setup() {
  const live = demoSet();
  live.cues[0].name = '*First (G)';
  live.cues[4].name = '*Second (Bb)';
  const fake = new FakeLive(live);
  const port = await fake.start();
  const client = new LiveClient({ port, timeoutMs: 500, heartbeatMs: 60_000 });
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ablecon-shepherd-keys-'));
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
  const ids = Object.fromEntries(controller.songs.map((s) => [s.name, s.id]));
  const match = (first: string | null, second: string | null): PlanMatch => {
    const p = plan('p1', '2026-11-29T13:00:00Z', [['First', first], ['Second', second], ['Doxology', 'G']], { title: 'Genesis 46-47' });
    return pickPlan([p], controller.songs.map((s) => ({ id: s.id, name: s.name })), now)!;
  };
  const row = (name: string) => controller.snapshot().rows.find((r) => r.name === name)!;
  const asked = () => controller.snapshot().keyProposals.map((p) => `${p.name}: ${p.now} (${p.nowSemitones}) → ${p.to} (${p.semitones})`);
  /** Since 1.23.0 nothing changes until someone says yes on the page: say yes to everything asked. */
  const yes = () => controller.answerShepherd(controller.snapshot().keyProposals.map((p) => ({ songId: p.songId, semitones: p.semitones })), []);
  return { asked, yes, fake, controller, until, ids, match, row, done: () => { client.stop(); fake.close(); } };
}

test("the songs get Shepherd's keys once someone says yes: shown on the page, kept with the song, changed by hand stays", async () => {
  const { controller, match, row, ids, asked, yes, done } = await setup();
  try {
    const notices: string[] = [];
    controller.on('notice', (n) => notices.push(n.text));
    await controller.applyShepherd(match('A', 'Bb'));
    assert.deepEqual(asked(), ['First: G (0) → A (2)'], 'asked first; Second is in Bb already');
    assert.equal(row('First').semitones, null, 'nothing changed yet');
    await yes();
    assert.deepEqual(asked(), []);
    assert.equal(row('First').semitones, 2, 'G → A');
    assert.equal(row('First').playedKey, 'A');
    assert.equal(row('Second').semitones, null, 'already in Bb: nothing moved');
    assert.deepEqual(row('First').shepherdKey, { key: 'A', set: true, plan: 'Sunday Morning: Genesis 46-47' });
    assert.deepEqual(row('Second').shepherdKey, { key: 'Bb', set: true, plan: 'Sunday Morning: Genesis 46-47' });
    assert.ok(notices.some((n) => n === 'Keys from Shepherd: First A'), notices.join(' | '));

    await controller.setKey(ids.First, 3); // by hand: up to Bb
    await controller.applyShepherd(match('A', 'Bb'));
    assert.equal(row('First').semitones, 3, 'a change by hand stays');
    assert.equal(row('First').shepherdKey!.set, false, 'the page shows Shepherd has another key');

    await controller.applyShepherd(match('F', 'Bb'));
    assert.deepEqual(asked(), ['First: Bb (3) → F (-2)']);
    await yes();
    assert.equal(row('First').semitones, -2, "Shepherd's key changed: G → F");

    await controller.applyShepherd(null);
    assert.equal(row('First').shepherdKey, null, 'no plan: no Shepherd tags');
    assert.equal(row('First').semitones, -2, 'keys stay as they were');
  } finally {
    done();
  }
});

test("Shepherd's keys wait while Live plays, then Ablecon asks; the cued song is moved in Live", async () => {
  const { fake, controller, until, ids, match, row, asked, yes, done } = await setup();
  try {
    await controller.cue(ids.First);
    fake.set.playing = true;
    fake.pushPosition();
    await until(() => controller.position.playing);
    await controller.applyShepherd(match('A', 'C'));
    assert.equal(row('First').semitones, null, 'nothing while Live plays');
    assert.deepEqual(asked(), [], 'and nothing asked');
    assert.equal(controller.snapshot().shepherd, null, 'no status without the sync');
    fake.set.playing = false;
    fake.pushPosition();
    await until(() => asked().length === 2);
    assert.ok(!fake.calls.some((c) => c.method === 'apply'), 'nothing sent to Live before the answer');
    await yes();
    assert.equal(row('First').semitones, 2);
    assert.equal(row('Second').semitones, 2, 'Bb → C');
    await until(() => controller.keyStatus.get(ids.First)?.semitones === 2);
    assert.ok(fake.calls.some((c) => c.method === 'apply'), 'the cued song was moved in Live');
  } finally {
    done();
  }
});

test("a key heard in the stems changes how far Shepherd's key is", async () => {
  const { fake, controller, ids, match, row, asked, yes, done } = await setup();
  try {
    await controller.applyShepherd(match('A', null));
    await yes();
    assert.equal(row('First').semitones, 2, 'from the locator\'s G');
    controller.heardKey = (id) => (id === ids.First ? { key: { pitch: 9, minor: false }, confidence: 0.95, next: { pitch: 4, minor: false }, nextConfidence: 0.6, confirmed: true, stems: 8 } : undefined);
    await controller.applyShepherd(match('A', null));
    await yes();
    // The stems are in A already: back to 0 in Live (First is the cued song, so it's applied at once), and
    // since 1.18.0 a key of 0, once applied, is off (null; Shepherd counts it as 0).
    assert.equal(fake.set.tracks[1].clips[0].pitch, 0, 'the stems are in A already: back to their own key');
    assert.equal(row('First').semitones, null);
    assert.equal(row('First').shepherdKey?.set, true, 'still marked as Shepherd\'s key');
    assert.equal(row('Second').shepherdKey, null, 'no key in Shepherd for it: no tag');
  } finally {
    done();
  }
});

test("what Shepherd set is saved with the song, so a restart doesn't undo a change by hand", async () => {
  const { parseStore, emptyStore, commit, activeSetlist } = await import('../src/store.ts');
  const mark = { key: 'Bb', from: 'B', semitones: -1 };
  const file = { version: 1 as const, entries: [{ songId: 's1', name: 'Battle Belongs', tempo: null, semitones: 1, shepherd: mark }], settings: emptyStore().settings };
  const { store, index } = commit(emptyStore(), -1, file);
  const back = parseStore(JSON.stringify(store));
  assert.deepEqual(back.songs.s1.shepherd, mark);
  assert.deepEqual(activeSetlist(back, index).entries[0].shepherd, mark);
  const broken = parseStore(JSON.stringify({ ...store, songs: { s1: { ...store.songs.s1, shepherd: { key: 'Bb' } } } }));
  assert.equal(broken.songs.s1.shepherd, undefined, 'a damaged mark is dropped, the song kept');
  assert.equal(broken.songs.s1.semitones, 1);
});

test("a song transposed in Live by hand: Shepherd's key counts from the recording, so it lands right", async () => {
  const A = parseKey('A')!;
  // Recorded in A, brought down 3 in Live (sounds F#), no key change in Ablecon.
  assert.deepEqual(decideKey({ id: 's', original: A, semitones: null, mark: null, liveTranspose: -3 }, 'G'),
    { id: 's', do: 'set', semitones: -2, mark: { key: 'G', from: 'A', semitones: -2 } }, 'A → G is −2 (not F# → G, +1)');
  assert.deepEqual(decideKey({ id: 's', original: A, semitones: null, mark: null, liveTranspose: -3 }, 'A'),
    { id: 's', do: 'set', semitones: 0, mark: { key: 'A', from: 'A', semitones: 0 } }, 'back to the recorded key: set 0, not left at −3');

  const { fake, controller, ids, match, row, asked, yes, done } = await setup();
  try {
    fake.set.tracks[1].clips[0].pitch = -3; // First's stem, -3 in Live
    await controller.readTransposes();
    const heardA = { key: A, confidence: 0.95, next: { pitch: 4, minor: false }, nextConfidence: 0.6, confirmed: true, stems: 8 };
    controller.heardKey = (id) => (id === ids.First ? heardA : undefined);
    await controller.applyShepherd(match('G', null));
    assert.deepEqual(asked(), ['First: F# (-3) → G (-2)'], 'now: as it sounds in Live');
    await yes();
    assert.equal(row('First').semitones, -2, 'the clips go to −2: A → G');
    assert.equal(`${row('First').originalKey} → ${row('First').playedKey}`, 'A → G');

    // Not clearly heard, and transposed in Live: the locator could name either key, so leave it.
    controller.heardKey = () => undefined;
    await controller.setKey(ids.First, null);
    fake.set.tracks[1].clips[0].pitch = -3;
    await controller.readTransposes();
    await controller.applyShepherd(match('F', null));
    assert.deepEqual(asked(), [], 'not guessed');
    assert.equal(row('First').semitones, null, 'not guessed');
    assert.equal(row('First').shepherdKey!.set, false, 'the tag says Shepherd has another key');
  } finally {
    done();
  }
});

test("a key changed in Shepherd reaches Ablecon on the next check, every minute, without asking", async () => {
  const { POLL_MS } = await import('../src/shepherd.ts');
  assert.equal(POLL_MS, 60_000, 'Ablecon checks Shepherd every minute');
  const shep = await fakeShepherd([{ id: 'p1', title: null, starts_at: '2026-12-06T13:00:00Z', updated_at: 'u1', items: [songItem('Angels (Glory To God)', 'A'), songItem('Always On Time', 'F')] }]);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ablecon-shepherd-'));
  const seen: Array<string | null | undefined> = [];
  const sync = new ShepherdSync({
    keyFile: path.join(dir, 's.json'), envKey: GOOD_KEY, baseUrl: shep.url, pollMs: 40, now: () => now,
    songs: () => [{ id: 'a', name: 'Angels' }, { id: 't', name: 'Always On Time' }],
    onMatch: (m) => seen.push(m?.matches.get('a')?.key), onStatus: () => {},
  });
  try {
    await sync.start();
    assert.equal(sync.match?.matches.get('a')?.key, 'A', '"Angels" is "Angels (Glory To God)"');
    // Jeremy changes Angels to C in Shepherd's plan.
    shep.plans[0].items[0].song!.key = 'C';
    shep.plans[0].updated_at = 'u2';
    const end = Date.now() + 2000;
    while (sync.match?.matches.get('a')?.key !== 'C') {
      if (Date.now() > end) throw new Error('the change never arrived');
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(seen.at(-1), 'C', 'the controller was given the new key');
  } finally {
    sync.stop();
    await shep.close();
  }
});

test("keeping a song's key: nothing changes, and it isn't asked again until Shepherd's key changes or Check Shepherd For Keys", async () => {
  const { fake, controller, ids, match, row, asked, yes, done } = await setup();
  try {
    await controller.applyShepherd(match('A', 'C'));
    assert.equal(asked().length, 2);
    await assert.rejects(controller.answerShepherd([{ songId: ids.First, semitones: 5 }], []), /worked out again/, 'only what the page showed');
    await controller.answerShepherd([], [ids.First]);
    assert.deepEqual(asked(), ['Second: Bb (0) → C (2)'], 'the other song still waits');
    await controller.answerShepherd([], [ids.Second]);
    await controller.applyShepherd(match('A', 'C'));
    assert.deepEqual(asked(), [], 'not asked every minute');
    assert.equal(row('First').semitones, null);
    assert.equal(row('First').shepherdKey!.set, false, 'the tag says Shepherd has another key');
    await controller.cue(ids.First);
    assert.ok(!fake.calls.some((c) => c.method === 'apply'), 'nothing was ever sent to Live');
    await controller.applyShepherd(match('A', 'C'), true);
    assert.equal(asked().length, 2, 'Check Shepherd For Keys asks again');
    await controller.applyShepherd(match('A', 'C'));
    assert.equal(asked().length, 2, 'and the question stays until it is answered');
    await controller.answerShepherd([], [ids.First, ids.Second]);
    await controller.applyShepherd(match('B', 'C'));
    assert.deepEqual(asked(), ['First: G (0) → B (4)'], "Shepherd's key changed: asked again");
    fake.set.playing = true;
    fake.pushPosition();
    await new Promise((r) => setTimeout(r, 50));
    await assert.rejects(yes(), /Live is playing/);
  } finally {
    done();
  }
});

test("Christmas Eve 2026: songs already transposed in Live are left alone, or asked about, never changed", async () => {
  const { fake, controller, ids, match, row, asked, done } = await setup();
  try {
    const clip = fake.set.tracks[1].clips[0];
    // What a Beautiful Name: -1 in Live by hand, key unclear, and a 0 Ablecon once worked out from the locator.
    // O Come O Come Emmanuel: -1 worked out from Bbm in another set, the clips here at -2.
    clip.pitch = -2;
    for (const [semitones, from] of [[0, 'G'], [-1, 'Bbm']] as const) {
      const c = controller as unknown as { store: { songs: Record<string, unknown> } };
      c.store = { ...c.store, songs: { ...c.store.songs, [ids.First]: { name: 'First', tempo: null, semitones, shepherd: { key: 'G', from, semitones } } } };
      await controller.refresh();
      assert.equal(row('First').semitones, null, 'a key nobody said yes to is dropped');
      await controller.cue(ids.First);
      assert.equal(clip.pitch, -2, 'cueing the song leaves Live alone');
    }
    const Bbm = { key: parseKey('Bbm')!, confidence: 0.9, next: parseKey('Bb')!, nextConfidence: 0.7, confirmed: true, stems: 21 };
    controller.heardKey = (id) => (id === ids.First ? Bbm : undefined);
    controller.songs = controller.songs.map((s) => (s.id === ids.First ? { ...s, key: parseKey('A')! } : s));
    await controller.applyShepherd(match('Am', null));
    assert.deepEqual(asked(), ['First: G#m (-2) → Am (-1)']);
    assert.equal(controller.snapshot().keyProposals[0].locatorAgrees, true, 'the locator already says A: not ticked on the page');
    assert.equal(clip.pitch, -2);
    // At -1 in Live it already is in Am: nothing to ask, and it counts as Shepherd's key.
    clip.pitch = -1;
    await controller.readTransposes();
    await controller.applyShepherd(match('Am', null));
    assert.deepEqual(asked(), []);
    assert.equal(row('First').semitones, null);
    assert.equal(row('First').shepherdKey!.set, true);
  } finally {
    done();
  }
});

test('a key someone said yes to stays with its set, but not with a song new to another set; by hand always stays', () => {
  const e = (songId: string, semitones: number | null, shepherd?: object) => ({ songId, name: songId, tempo: null, semitones, ...(shepherd ? { shepherd } : {}) });
  const yes = { key: 'A', from: 'G', semitones: 2, asked: true };
  const old = { key: 'A', from: 'G', semitones: 2 };
  const file = { ...emptySetlist(), entries: [e('here', 2, yes), e('new', 2, yes), e('before', 2, old), e('hand', 3, old), e('handnew', 3)] } as SetlistFile;
  assert.deepEqual(dropUnasked(file, new Set(['here', 'before', 'hand'])).entries.map((x) => x.semitones), [2, null, null, 3, 3]);
});

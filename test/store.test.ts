import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as st from '../src/store.ts';
import { activeSetlist, commit, emptyStore, parseStore, pickSet } from '../src/store.ts';
import { reconcile, setlistRows } from '../src/setlist.ts';
import type { Song } from '../src/types.ts';

const song = (name: string, start = 0): Song => ({ id: name.toLowerCase(), name, key: null, start, end: start + 8, stopAtEnd: true, sections: [] });
const ids = (f: { entries: Array<{ songId: string }> }) => f.entries.map((e) => e.songId);
const here = path.dirname(fileURLToPath(import.meta.url));

/** What the controller does when a Live set is read. */
function open(store: st.StoreFile, songs: Song[]) {
  const index = st.pickSet(store, songs);
  const { file } = reconcile(st.activeSetlist(store, index), songs);
  const active = st.pruneMissing(st.withSongSettings(file, store), songs);
  return { ...st.commit(store, index, active, new Date().toISOString()), active };
}

test('the old shared setlist: leftovers from other sets disappear, settings stay', async () => {
  const text = await readFile(path.join(here, 'fixtures/legacy-setlist.json'), 'utf8');
  const store = st.parseStore(text);
  assert.equal(store.sets.length, 1);
  assert.equal(store.sets[0].legacy, true);
  assert.equal(store.sets[0].songIds.length, 25);
  const sunday = [song('It Really Is Amazing Grace'), song('King Of Kings', 540), song('How Great Thou Art', 864), song('Christ Is Enough', 1376)];
  const { store: after, active, index } = open(store, sunday);
  assert.equal(index, 0, 'recognised as the same set');
  assert.deepEqual(ids(active), ['it really is amazing grace', 'king of kings', 'how great thou art', 'christ is enough']);
  assert.equal(active.entries[0].tempo, 128, "Amazing Grace's tempo kept");
  assert.equal(active.entries[1].semitones, 0, "King Of Kings' key kept");
  assert.equal(after.sets[0].legacy, undefined, 'converted on first use');
  assert.equal(after.settings.sectionsTrack, 'Sections');
});

test('each Live set keeps its own order; song settings follow the song', () => {
  let store = st.emptyStore();
  const setA = [song('A1'), song('A2', 10), song('Shared', 20), song('A3', 30)];
  const setB = [song('B1'), song('Shared', 10), song('B2', 20), song('B3', 30)];

  let r = open(store, setA);
  store = r.store;
  // Reorder set A and give the shared song a key.
  let a = { ...r.active, entries: [r.active.entries[3], r.active.entries[0], r.active.entries[1], { ...r.active.entries[2], semitones: 2 }] };
  store = st.commit(store, r.index, a).store;

  r = open(store, setB);
  store = r.store;
  assert.equal(r.index, 1, 'next week is a new setlist');
  assert.deepEqual(ids(r.active), ['b1', 'shared', 'b2', 'b3'], 'arrangement order, nothing from set A');
  // Until 1.24.0 the key change came along. Now each set's markers say what key its songs are in.
  assert.equal(r.active.entries[1].semitones, null, "set A's key change stays with set A");

  r = open(store, setA);
  assert.equal(r.index, 0, 'set A recognised again');
  assert.deepEqual(ids(r.active), ['a3', 'a1', 'a2', 'shared'], "set A's order is back");
  assert.equal(r.active.entries[3].semitones, 2, 'and its key change');
});

test('renaming or adding a song keeps the same setlist', () => {
  let store = st.emptyStore();
  let r = open(store, [song('One'), song('Two', 10), song('Three', 20), song('Four', 30)]);
  store = st.commit(store, r.index, { ...r.active, entries: [...r.active.entries].reverse() }).store;
  r = open(store, [song('One'), song('Two', 10), song('Three', 20), song('Four!', 30), song('Five', 40)]);
  assert.equal(r.index, 0);
  assert.deepEqual(ids(r.active), ['three', 'four!', 'five', 'two', 'one'], "kept order; the renamed song was dropped (no settings) and new ones added after the song before them in Live");
});

test('a missing song with a tempo or key stays listed so a rename is noticed', () => {
  let store = st.emptyStore();
  let r = open(store, [song('One'), song('Two', 10), song('Three', 20)]);
  const withKey = { ...r.active, entries: r.active.entries.map((e) => (e.songId === 'two' ? { ...e, semitones: -1 } : e)) };
  store = st.commit(store, r.index, withKey).store;
  r = open(store, [song('One'), song('Too', 10), song('Three', 20)]);
  assert.deepEqual(ids(r.active), ['one', 'too', 'two', 'three']);
});

test('the best-matching set wins, and old sets are trimmed', () => {
  let store = st.emptyStore();
  for (let w = 0; w < 70; w++) store = open(store, [song(`W${w}a`), song(`W${w}b`, 10)]).store;
  assert.equal(store.sets.length, 60);
  assert.ok(!store.sets.some((s) => s.songIds.includes('w0a')), 'the oldest weeks went');
  assert.ok(store.sets.some((s) => s.songIds.includes('w69a')));
});

test('a stored file round-trips and rejects junk', () => {
  let store = st.emptyStore();
  store = open(store, [song('One'), song('Two', 10)]).store;
  const again = st.parseStore(JSON.stringify(store));
  assert.deepEqual(again, store);
  assert.throws(() => st.parseStore('{"version":3}'), /not an Ablecon setlist/);
  const messy = st.parseStore(JSON.stringify({ version: 2, songs: { x: { tempo: 5000, semitones: 3 } }, sets: [{ songIds: ['x', 'x', 7] }], settings: { jumpBars: 3 } }));
  assert.deepEqual(messy.songs.x, { name: 'x', tempo: null, semitones: 3 });
  assert.deepEqual(messy.sets[0].songIds, ['x']);
  assert.equal(messy.settings.jumpBars, 2);
});

test('sections taken out are kept with their set\'s setlist, and read back', () => {
  const songs = [{ id: 'a', name: 'A', key: null, start: 0, end: 10, stopAtEnd: true, sections: [] }];
  const rec = { id: 'r1', name: 'Bridge', at: 48, from: 48, to: 64, backup: '/Sets/Backup/x [2026-12-01 120000].als', removedAt: '2026-12-01T12:00:00.000Z' };
  const file = { ...activeSetlist(emptyStore(), -1), entries: [{ songId: 'a', name: 'A', tempo: null, semitones: null }], removed: { a: [rec] } };
  const { store, index } = commit(emptyStore(), -1, file);
  const back = parseStore(JSON.stringify(store));
  assert.deepEqual(back.sets[index].removed, { a: [rec] });
  assert.deepEqual(activeSetlist(back, index).removed, { a: [rec] });
  assert.equal(pickSet(back, songs), index);
  const broken = JSON.parse(JSON.stringify(store));
  broken.sets[index].removed = { a: [{ ...rec, at: 'x' }], b: 'nope' };
  assert.equal(parseStore(JSON.stringify(broken)).sets[index].removed, undefined, 'anything not a removed section is dropped');
  const other = commit(store, -1, { ...activeSetlist(store, -1), entries: [{ songId: 'z', name: 'Z', tempo: null, semitones: null }] });
  assert.equal(activeSetlist(other.store, other.index).removed, undefined, 'another set has its own');
});

test('songs swapped are kept with their set\'s setlist, and read back; the swapped-in song\'s row says what it replaced', () => {
  const rec = { id: 's1', oldName: 'Old', newName: 'New', backup: '/Sets/Backup/x [2026-12-01 120000].als', start: 40, next: 120, stopAtEnd: true, swappedAt: '2026-12-01T12:00:00.000Z' };
  const file = { ...activeSetlist(emptyStore(), -1), entries: [{ songId: 'new', name: 'New', tempo: null, semitones: null }], swaps: [rec] };
  const { store, index } = commit(emptyStore(), -1, file);
  const back = parseStore(JSON.stringify(store));
  assert.deepEqual(back.sets[index].swaps, [rec]);
  assert.deepEqual(activeSetlist(back, index).swaps, [rec]);
  const rows = setlistRows(activeSetlist(back, index), [{ id: 'new', name: 'New', key: null, start: 40, end: 100, stopAtEnd: true, sections: [] }], 120).rows;
  assert.deepEqual(rows[0].swappedFrom, rec);
  const broken = JSON.parse(JSON.stringify(store));
  broken.sets[index].swaps = [{ ...rec, start: 'x' }, 'nope'];
  assert.equal(parseStore(JSON.stringify(broken)).sets[index].swaps, undefined, 'anything not a swap is dropped');
});

test('songs taken out are kept with their set\'s setlist, and read back (a last song\'s end too)', () => {
  const rec = { id: 'r1', name: 'Second', backup: '/Sets/Backup/x.als', before: { name: 'First', start: 0, end: 32, stopAtEnd: true }, song: { name: 'Second', start: 40, end: Infinity, stopAtEnd: false }, after: null, removedAt: '2026-12-01T12:00:00.000Z' };
  const file = { ...activeSetlist(emptyStore(), -1), entries: [{ songId: 'first', name: 'First', tempo: null, semitones: null }], removedSongs: [rec] };
  const { store, index } = commit(emptyStore(), -1, file);
  const back = parseStore(JSON.stringify(store));
  assert.deepEqual(back.sets[index].removedSongs, [rec]);
  assert.deepEqual(activeSetlist(back, index).removedSongs, [rec]);
  const broken = JSON.parse(JSON.stringify(store));
  broken.sets[index].removedSongs = [{ ...rec, song: null }, 'nope'];
  assert.equal(parseStore(JSON.stringify(broken)).sets[index].removedSongs, undefined, 'anything not a removed song is dropped');
});

test('songs joined at their Ending are kept with their set\'s setlist, and read back', () => {
  const rec = { name: 'First', backup: '/Sets/Backup/x.als', cut: 92, stop: 104, next: 112 };
  const file = { ...activeSetlist(emptyStore(), -1), entries: [{ songId: 'first', name: 'First', tempo: null, semitones: null }], joins: [rec] };
  const { store, index } = commit(emptyStore(), -1, file);
  const back = parseStore(JSON.stringify(store));
  assert.deepEqual(activeSetlist(back, index).joins, [rec]);
  const broken = JSON.parse(JSON.stringify(store));
  broken.sets[index].joins = [{ ...rec, cut: 'x' }, { ...rec, stop: 1 }, null];
  assert.equal(parseStore(JSON.stringify(broken)).sets[index].joins, undefined, 'anything not a join is dropped');
});

test('two saves at once: both are written, the last one stays, and the file is always whole', async () => {
  const file = path.join(await mkdtemp(path.join(os.tmpdir(), 'ablecon-store-')), 'setlist.json');
  const store = (n: number): st.StoreFile => ({ ...emptyStore(), songs: Object.fromEntries(Array.from({ length: n }, (_, i) => [`s${i}`, { name: `S${i}`, tempo: null, semitones: null }])) });
  await Promise.all(Array.from({ length: 40 }, (_, i) => st.saveStore(file, store(i % 2 ? 3 : 400))));
  assert.equal(Object.keys((await st.loadStore(file)).songs).length, 3);
});

test('a damaged setlist file is put aside; the copy from the last good start is used; a newer one is left alone', async () => {
  const file = path.join(await mkdtemp(path.join(os.tmpdir(), 'ablecon-store-')), 'setlist.json');
  await st.saveStore(file, { ...emptyStore(), songs: { a: { name: 'A', tempo: 80, semitones: null } } });
  await st.loadStore(file); // a good start
  await writeFile(file, '{"version": 2, "so');
  const said: string[] = [];
  assert.equal((await st.loadStore(file, (t) => said.push(t))).songs.a.tempo, 80);
  assert.match(said[0], /copy from its last good start/);
  assert.equal((await st.loadStore(file)).songs.a.tempo, 80, 'still there when Ablecon is closed before saving anything');
  await writeFile(file, '{"version": 3, "what": 1}');
  await assert.rejects(st.loadStore(file), /could not read setlist/);
  assert.equal(await readFile(file, 'utf8'), '{"version": 3, "what": 1}');
});

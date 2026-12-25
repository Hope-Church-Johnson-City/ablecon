// What Ablecon keeps on disk: a setlist (song order) for each Live set it has
// seen, and settings (tempo, key) for each song, shared by every set the song
// appears in.
//
// A Live set is recognised by its songs, because Live doesn't tell a Remote
// Script which file is open. The stored setlist whose songs best match the
// open set is used (so renaming or adding a song keeps the setlist); a set
// with mostly different songs, like next Sunday's, gets a new one.

import { promises as fs } from 'node:fs';
import { DEFAULT_SETTINGS, parseJoin, parseRemoved, parseRemovedSong, parseSwap, parseSetlistFile, setSettings, validateSemitones, validateTempo } from './setlist.ts';
import type { HandKey, JoinRecord, OutputPreset, RemovedSection, RemovedSong, SwapRecord, SetlistEntry, SetlistFile, SetlistSettings, ShepherdMark, Song, Transition } from './types.ts';

export interface SongSettings {
  name: string;
  tempo: number | null;
  semitones: number | null; // a key change from before 1.24.0 (now kept with the set: StoredSet.keys)
  seenTempo?: number;
  old?: ShepherdMark; // what a version before 1.24.0 did because of Shepherd's key (see migrateKeys)
}

export interface StoredSet {
  songIds: string[]; // setlist order
  lastUsed: string; // ISO time
  legacy?: boolean; // the single shared setlist from before sets were kept apart
  removed?: Record<string, RemovedSection[]>; // sections taken out of this set's songs (Session Builder)
  swaps?: SwapRecord[]; // songs swapped for others in this set (Session Builder)
  keys?: Record<string, { semitones: number; applied?: number }>; // key changes not in Live yet, or (Pitch devices) set at every cue
  removedSongs?: RemovedSong[]; // songs taken out of this set (Session Builder)
  joins?: JoinRecord[]; // songs joined to the next one at their Ending (Session Builder)
  handKeys?: Record<string, HandKey>; // keys changed by hand in Ablecon
  shepherdMoved?: Record<string, string>; // songs moved to Shepherd's key, and that key
  transitions?: Record<string, Transition>; // what songs do at their STOP in this set
  markersChecked?: true;
}

export interface StoreFile {
  version: 2;
  songs: Record<string, SongSettings>;
  sets: StoredSet[];
  settings: SetlistSettings;
  outputPresets?: OutputPreset[]; // shared by every Live set
  keysByMarker?: true; // since 1.24.0 a song's key is the one in its marker (see migrateKeys)
}

const MAX_SETS = 60;
const SAME_SET = 0.5; // share of songs in common (of both sets together) to count as the same set
const LEGACY_SAME_SET = 0.75; // share of the open set's songs found in the old shared setlist

export function emptyStore(): StoreFile {
  return { version: 2, songs: {}, sets: [], settings: { ...DEFAULT_SETTINGS } };
}

// ---- matching a Live set to a stored setlist ------------------------------------

/** Index of the stored setlist for the open set, or -1 when it's a new set. */
export function pickSet(store: StoreFile, songs: Song[]): number {
  const current = new Set(songs.map((s) => s.id));
  if (current.size === 0) return -1;
  let best = -1;
  let bestScore = 0;
  store.sets.forEach((set, i) => {
    const ids = new Set(set.songIds);
    let common = 0;
    for (const id of current) if (ids.has(id)) common++;
    let score: number;
    if (set.legacy) {
      const share = common / current.size;
      score = share >= LEGACY_SAME_SET ? share : 0;
    } else {
      const union = new Set([...current, ...ids]).size;
      const jaccard = union ? common / union : 0;
      score = jaccard >= SAME_SET ? jaccard : 0;
    }
    const newer = best >= 0 && score === bestScore && set.lastUsed > store.sets[best].lastUsed;
    if (score > bestScore || newer) {
      best = i;
      bestScore = score;
    }
  });
  return best;
}

/** The setlist for stored set `index` (-1: empty), with each song's saved settings. */
export function activeSetlist(store: StoreFile, index: number): SetlistFile {
  const ids = index >= 0 ? store.sets[index].songIds : [];
  const keyOf = (id: string): Pick<SetlistEntry, 'semitones' | 'applied'> =>
    store.sets[index].keys?.[id] ?? { semitones: store.sets[index].legacy ? store.songs[id]?.semitones ?? null : null };
  const file: SetlistFile = { version: 1, entries: ids.map((id) => ({ songId: id, name: store.songs[id]?.name ?? id, tempo: null, ...keyOf(id) })), settings: store.settings };
  const removed = index >= 0 ? store.sets[index].removed : undefined;
  if (removed && Object.keys(removed).length) file.removed = removed;
  const swaps = index >= 0 ? store.sets[index].swaps : undefined;
  if (swaps?.length) file.swaps = swaps;
  const removedSongs = index >= 0 ? store.sets[index].removedSongs : undefined;
  if (removedSongs?.length) file.removedSongs = removedSongs;
  const set = index >= 0 ? store.sets[index] : undefined;
  if (set?.handKeys && Object.keys(set.handKeys).length) file.handKeys = set.handKeys;
  if (set?.shepherdMoved) file.shepherdMoved = set.shepherdMoved;
  if (set?.joins?.length) file.joins = set.joins;
  if (set?.transitions) file.transitions = set.transitions;
  if (set?.markersChecked) file.markersChecked = true;
  return withSongSettings(file, store);
}

/** Give each entry the tempo saved for its song (e.g. from another set). Its key is the set's own: the marker says it. */
export function withSongSettings(file: SetlistFile, store: StoreFile): SetlistFile {
  const entries = file.entries.map((e): SetlistEntry => {
    const saved = store.songs[e.songId];
    if (!saved) return e;
    const out: SetlistEntry = { ...e, tempo: saved.tempo };
    if (saved.seenTempo !== undefined) out.seenTempo = saved.seenTempo;
    else delete out.seenTempo;
    return out;
  });
  return { ...file, entries };
}

/**
 * Drop songs that aren't in the open set, unless they have a tempo or key
 * (then they stay, marked missing, in case a locator was renamed).
 */
export function pruneMissing(file: SetlistFile, songs: Song[]): SetlistFile {
  const present = new Set(songs.map((s) => s.id));
  return { ...file, entries: file.entries.filter((e) => present.has(e.songId) || e.tempo !== null || e.semitones !== null) };
}

/**
 * Write the active setlist back into the store: song settings into the
 * shared library, order into stored set `index` (-1 adds a new set).
 */
export function commit(store: StoreFile, index: number, file: SetlistFile, now = new Date().toISOString()): { store: StoreFile; index: number } {
  const songs = { ...store.songs };
  for (const e of file.entries) {
    const s: SongSettings = { name: e.name, tempo: e.tempo, semitones: null };
    if (e.seenTempo != null) s.seenTempo = e.seenTempo;
    const old = store.songs[e.songId]?.old;
    if (old) s.old = old;
    songs[e.songId] = s;
  }
  let sets = store.sets.slice();
  const entry: StoredSet = { songIds: file.entries.map((e) => e.songId), lastUsed: now };
  if (file.removed && Object.keys(file.removed).length) entry.removed = file.removed;
  if (file.swaps?.length) entry.swaps = file.swaps;
  if (file.removedSongs?.length) entry.removedSongs = file.removedSongs;
  if (file.joins?.length) entry.joins = file.joins;
  if (file.handKeys && Object.keys(file.handKeys).length) entry.handKeys = file.handKeys;
  if (file.shepherdMoved) entry.shepherdMoved = file.shepherdMoved;
  if (file.transitions && Object.keys(file.transitions).length) entry.transitions = file.transitions;
  if (file.markersChecked) entry.markersChecked = true;
  const keys = file.entries.filter((e) => e.semitones !== null).map((e) => [e.songId, { semitones: e.semitones!, ...(e.applied !== undefined ? { applied: e.applied } : {}) }]);
  if (keys.length) entry.keys = Object.fromEntries(keys);
  if (index >= 0 && index < sets.length) {
    sets[index] = entry;
  } else if (entry.songIds.length > 0) {
    sets.push(entry);
    index = sets.length - 1;
  } else {
    index = -1;
  }
  if (sets.length > MAX_SETS) {
    const keep = sets.map((s, i) => ({ s, i })).sort((a, b) => (a.s.lastUsed < b.s.lastUsed ? 1 : -1)).slice(0, MAX_SETS).map((x) => x.i);
    const kept = new Set(keep);
    const active = sets[index];
    sets = sets.filter((_, i) => kept.has(i));
    index = active ? sets.indexOf(active) : -1;
  }
  return { store: { ...store, songs, sets, settings: file.settings }, index };
}

// ---- file I/O ----------------------------------------------------------------

/** A saved Shepherd mark, or null when it's missing or not one. */
function parseMark(raw: unknown): ShepherdMark | null {
  const m = raw as Partial<ShepherdMark> | null;
  if (!m || typeof m !== 'object' || typeof m.key !== 'string' || typeof m.from !== 'string') return null;
  const semitones = safe(() => validateSemitones(m.semitones));
  return semitones === null ? null : { key: m.key, from: m.from, semitones };
}

/** Read either the current format or the single shared setlist from before. */
export function parseStore(text: string): StoreFile {
  const data = JSON.parse(text) as Partial<StoreFile> & { entries?: unknown };
  if (data && Array.isArray(data.entries)) {
    const old = parseSetlistFile(text);
    const store: StoreFile = { ...emptyStore(), settings: old.settings };
    for (const e of old.entries) {
      const s: SongSettings = { name: e.name, tempo: e.tempo, semitones: e.semitones };
      if (e.seenTempo != null) s.seenTempo = e.seenTempo;
      store.songs[e.songId] = s;
    }
    if (old.entries.length) store.sets.push({ songIds: old.entries.map((e) => e.songId), lastUsed: new Date(0).toISOString(), legacy: true });
    return store;
  }
  if (!data || data.version !== 2 || typeof data.songs !== 'object' || !Array.isArray(data.sets)) {
    throw new Error('not an Ablecon setlist file');
  }
  const store = emptyStore();
  for (const [id, raw] of Object.entries(data.songs ?? {})) {
    if (!raw || typeof raw !== 'object') continue;
    const s: SongSettings = {
      name: typeof raw.name === 'string' ? raw.name : id,
      tempo: safe(() => validateTempo(raw.tempo)),
      semitones: safe(() => validateSemitones(raw.semitones)),
    };
    const seen = safe(() => validateTempo(raw.seenTempo));
    if (seen !== null) s.seenTempo = seen;
    const old = parseMark(raw.old ?? (raw as { shepherd?: unknown }).shepherd); // "shepherd" before 1.24.0
    if (old) s.old = old;
    store.songs[id] = s;
  }
  for (const raw of data.sets) {
    if (!raw || !Array.isArray(raw.songIds)) continue;
    const ids = [...new Set(raw.songIds.filter((x): x is string => typeof x === 'string'))];
    const set: StoredSet = { songIds: ids, lastUsed: typeof raw.lastUsed === 'string' ? raw.lastUsed : new Date(0).toISOString() };
    if (raw.legacy) set.legacy = true;
    if (raw.removed && typeof raw.removed === 'object') {
      const removed: Record<string, RemovedSection[]> = {};
      for (const [id, list] of Object.entries(raw.removed)) {
        const ok = Array.isArray(list) ? list.map(parseRemoved).filter((r): r is RemovedSection => !!r) : [];
        if (ok.length) removed[id] = ok;
      }
      if (Object.keys(removed).length) set.removed = removed;
    }
    if (Array.isArray(raw.removedSongs)) {
      const songs = raw.removedSongs.map(parseRemovedSong).filter((r): r is RemovedSong => !!r);
      if (songs.length) set.removedSongs = songs;
    }
    if (Array.isArray(raw.joins)) {
      const joins = raw.joins.map(parseJoin).filter((r): r is JoinRecord => !!r);
      if (joins.length) set.joins = joins;
    }
    if (Array.isArray(raw.swaps)) {
      const swaps = raw.swaps.map(parseSwap).filter((r): r is SwapRecord => !!r);
      if (swaps.length) set.swaps = swaps;
    }
    if (raw.markersChecked === true) set.markersChecked = true;
    if (raw.transitions && typeof raw.transitions === 'object') {
      const ok = Object.entries(raw.transitions).filter(([, t]) => t === 'stop' || t === 'link');
      if (ok.length) set.transitions = Object.fromEntries(ok);
    }
    if (raw.keys && typeof raw.keys === 'object') {
      const keys: NonNullable<StoredSet['keys']> = {};
      for (const [id, k] of Object.entries(raw.keys)) {
        const semitones = safe(() => validateSemitones(k?.semitones));
        const applied = safe(() => validateSemitones(k?.applied));
        if (semitones !== null) keys[id] = { semitones, ...(applied !== null ? { applied } : {}) };
      }
      if (Object.keys(keys).length) set.keys = keys;
    }
    if (raw.shepherdMoved && typeof raw.shepherdMoved === 'object') {
      const ok = Object.entries(raw.shepherdMoved).filter(([, k]) => typeof k === 'string');
      if (ok.length) set.shepherdMoved = Object.fromEntries(ok);
    }
    if (raw.handKeys && typeof raw.handKeys === 'object') {
      const ok = Object.entries(raw.handKeys).filter(([, h]) => !!h && typeof h === 'object' && typeof h.to === 'string' && (h.key === null || typeof h.key === 'string'));
      if (ok.length) set.handKeys = Object.fromEntries(ok.map(([id, h]) => [id, { key: h.key, to: h.to }]));
    }
    store.sets.push(set);
  }
  if (data.keysByMarker === true) store.keysByMarker = true;
  const presets = parseOutputPresets(data.outputPresets);
  if (presets.length) store.outputPresets = presets;
  for (const [k, v] of Object.entries(data.settings ?? {})) {
    try {
      store.settings = setSettings({ version: 1, entries: [], settings: store.settings }, { [k]: v }).settings;
    } catch {
      // keep the default for anything invalid
    }
  }
  return store;
}

function safe<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch {
    return null;
  }
}

/** Output presets from the file; anything malformed is left out. */
export function parseOutputPresets(raw: unknown): OutputPreset[] {
  if (!Array.isArray(raw)) return [];
  const out: OutputPreset[] = [];
  for (const p of raw) {
    if (!p || typeof p !== 'object' || typeof (p as OutputPreset).name !== 'string') continue;
    const name = (p as OutputPreset).name.trim();
    const outputs: OutputPreset['outputs'] = {};
    for (const [track, o] of Object.entries((p as OutputPreset).outputs ?? {})) {
      if (!o || typeof o !== 'object' || typeof o.type !== 'string' || !o.type) continue;
      outputs[track] = { type: o.type, channel: typeof o.channel === 'string' && o.channel ? o.channel : null };
    }
    if (name && !out.some((x) => x.name.toLowerCase() === name.toLowerCase())) out.push({ name, outputs });
  }
  return out;
}

/**
 * Before 1.24.0 a song's key change was kept with the song and set again in every Live set it was in,
 * counted from the key it was recorded in. Now the set itself says what key a song is in (the clips and
 * the marker), so those changes are let go: the clips stay as they are. What Ablecon did because of
 * Shepherd is kept aside, to put right the markers it left behind (markerNamesRecording).
 */
export function migrateKeys(store: StoreFile): StoreFile {
  if (store.keysByMarker) return store;
  const songs = Object.fromEntries(Object.entries(store.songs).map(([id, s]) => {
    const old = s.old && s.old.semitones === s.semitones ? s.old : undefined;
    const { old: _old, ...rest } = s;
    return [id, { ...rest, semitones: null, ...(old ? { old } : {}) }];
  }));
  return { ...store, songs, keysByMarker: true };
}

/** The setlist file as it was when Ablecon last opened it without trouble. */
export const backupOf = (path: string) => `${path}.backup`;

/**
 * Reads the setlist file. A damaged one must not keep Ablecon from opening before a service: it's kept
 * under another name, the copy from the last good start is used (or an empty one), and `warn` says so.
 */
export async function loadStore(path: string, warn: (text: string) => void = () => {}): Promise<StoreFile> {
  let text: string;
  try {
    text = await fs.readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return emptyStore();
    throw new Error(`could not read setlist ${path}: ${(err as Error).message}`);
  }
  try {
    const store = parseStore(text);
    await fs.writeFile(backupOf(path), text, 'utf8').catch(() => {});
    return store;
  } catch (err) {
    // From a newer Ablecon: not damaged, and not to be replaced.
    if (Number(safe(() => (JSON.parse(text) as { version?: unknown }).version)) > 2) throw new Error(`could not read setlist ${path}: ${(err as Error).message}`);
    const aside = `${path}.damaged-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    await fs.copyFile(path, aside);
    const good = await fs.readFile(backupOf(path), 'utf8').then(parseStore).catch(() => null);
    warn(good
      ? 'Ablecon\'s setlist file was damaged, so it opened the copy from its last good start. Check your song order, tempos and keys.'
      : 'Ablecon\'s setlist file was damaged, so it started with a new one. Check your song order, tempos and keys.');
    // Written back at once: Ablecon may be closed again before anything else saves it.
    if (good) await saveStore(path, good);
    else await fs.rm(path, { force: true });
    return good ?? emptyStore();
  }
}

const saving = new Map<string, Promise<void>>();

/** Saves one at a time and in order: two at once would write over each other's half-written file. */
export function saveStore(path: string, store: StoreFile): Promise<void> {
  const text = JSON.stringify(store, null, 2) + '\n';
  const write = async () => {
    const tmp = `${path}.tmp`;
    await fs.writeFile(tmp, text, 'utf8');
    await fs.rename(tmp, path);
  };
  const next = (saving.get(path) ?? Promise.resolve()).then(write, write);
  saving.set(path, next.catch(() => {}));
  return next;
}

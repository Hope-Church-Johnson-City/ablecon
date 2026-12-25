// The setlist: an ordering of songs (plus tempo and key per song) kept in a
// JSON file, separate from the Live set, so reordering never edits the set.

import { promises as fs } from 'node:fs';
import { keyLabel, transposeKey } from './keys.ts';
import { songIdFor } from './locators.ts';
import type { EndOfSong, SetlistEntry, SetlistFile, SetlistSettings, HandKey, Song, RemovedSection, SwapRecord, RemovedSong, JoinRecord, SongPlace, Transition } from './types.ts';

export const DEFAULT_SETTINGS: SetlistSettings = { endOfSong: 'stop', noKeyTag: '[nokey], click, guide', sectionsTrack: 'Sections', jumpBars: 2 };
const JUMP_BARS = [1, 2, 4];
const END_MODES: EndOfSong[] = ['stop', 'next', 'continue'];

export function emptySetlist(): SetlistFile {
  return { version: 1, entries: [], settings: { ...DEFAULT_SETTINGS } };
}

/**
 * Lines the saved setlist up with the songs found in Live. Saved order wins;
 * a song Live has that the setlist lacks goes right after the song before it in
 * the arrangement (the set's first song: right before the one after it); entries whose song disappeared stay (shown as missing) so a typo in
 * a locator doesn't throw away their tempo and key.
 */
export function reconcile(file: SetlistFile, songs: Song[]): { file: SetlistFile; changed: boolean } {
  const byId = new Map(songs.map((s) => [s.id, s]));
  let changed = false;
  const seen = new Set<string>();
  const entries: SetlistEntry[] = [];
  for (const entry of file.entries) {
    if (seen.has(entry.songId)) {
      changed = true; // drop duplicate rows
      continue;
    }
    seen.add(entry.songId);
    const song = byId.get(entry.songId);
    if (song && song.name !== entry.name) {
      entries.push({ ...entry, name: song.name });
      changed = true;
    } else {
      entries.push(entry);
    }
  }
  // (Until 1.22.3 new songs went to the end: on Christmas Eve 2026 the set's first song was listed 5th.)
  const inLive = songs.slice().sort((a, b) => a.start - b.start);
  inLive.forEach((song, i) => {
    if (seen.has(song.id)) return;
    const at = (s: Song | undefined) => (s ? entries.findIndex((e) => e.songId === s.id) : -1);
    const before = at(inLive[i - 1]); // already in the list: songs are placed first to last
    const after = i === 0 ? at(inLive.find((s) => seen.has(s.id))) : -1;
    const place = before >= 0 ? before + 1 : after >= 0 ? after : entries.length;
    entries.splice(place, 0, { songId: song.id, name: song.name, tempo: null, semitones: null });
    changed = true;
  });
  return { file: { ...file, entries }, changed };
}

export function moveEntry(file: SetlistFile, from: number, to: number): SetlistFile {
  const n = file.entries.length;
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from >= n || to < 0 || to >= n) {
    throw new Error(`cannot move entry ${from} to ${to}`);
  }
  const entries = file.entries.slice();
  const [item] = entries.splice(from, 1);
  entries.splice(to, 0, item);
  return { ...file, entries };
}

/** Replace the order with the given list of song ids (must be a permutation). */
export function reorder(file: SetlistFile, songIds: string[]): SetlistFile {
  const byId = new Map(file.entries.map((e) => [e.songId, e]));
  if (songIds.length !== file.entries.length || new Set(songIds).size !== songIds.length || !songIds.every((id) => byId.has(id))) {
    throw new Error('new order must list every setlist entry exactly once');
  }
  return { ...file, entries: songIds.map((id) => byId.get(id)!) };
}

export function removeEntry(file: SetlistFile, songId: string): SetlistFile {
  return { ...file, entries: file.entries.filter((e) => e.songId !== songId) };
}

function updateEntry(file: SetlistFile, songId: string, patch: Partial<SetlistEntry>): SetlistFile {
  if (!file.entries.some((e) => e.songId === songId)) throw new Error(`no setlist entry for "${songId}"`);
  return { ...file, entries: file.entries.map((e) => (e.songId === songId ? { ...e, ...patch } : e)) };
}

export function validateTempo(tempo: unknown): number | null {
  if (tempo === null || tempo === undefined || tempo === '') return null;
  const n = Number(tempo);
  if (!Number.isFinite(n) || n < 20 || n > 999) throw new Error('tempo must be between 20 and 999 BPM');
  return Math.round(n * 100) / 100;
}

export function validateSemitones(semitones: unknown): number | null {
  if (semitones === null || semitones === undefined || semitones === '') return null;
  const n = Number(semitones);
  if (!Number.isInteger(n) || n < -12 || n > 12) throw new Error('key change must be a whole number from -12 to +12');
  return n;
}

export function setTempo(file: SetlistFile, songId: string, tempo: unknown): SetlistFile {
  return updateEntry(file, songId, { tempo: validateTempo(tempo) });
}

export function setSemitones(file: SetlistFile, songId: string, semitones: unknown): SetlistFile {
  return updateEntry(file, songId, { semitones: validateSemitones(semitones) });
}

/** A key change that's in Live: over, or (songs with Pitch devices) kept, since every song sets those. */
export function setApplied(file: SetlistFile, songId: string, applied: number | null): SetlistFile {
  const next = updateEntry(file, songId, { semitones: applied });
  return { ...next, entries: next.entries.map((e) => {
    if (e.songId !== songId) return e;
    const { applied: _was, ...rest } = e;
    return applied === null ? rest : { ...rest, applied };
  }) };
}

/** Remember (or with null forget) that a song's key was changed by hand. */
export function setHandKey(file: SetlistFile, songId: string, hand: HandKey | null): SetlistFile {
  const { [songId]: _was, ...others } = file.handKeys ?? {};
  const handKeys = hand ? { ...others, [songId]: hand } : others;
  const { handKeys: _all, ...rest } = file;
  return Object.keys(handKeys).length ? { ...rest, handKeys } : rest;
}

/** Choose what happens at a song's STOP in this set. */
export function setTransition(file: SetlistFile, songId: string, transition: unknown): SetlistFile {
  if (transition !== 'stop' && transition !== 'link') throw new Error('a song can end with Stop or AutoLink');
  return { ...updateEntry(file, songId, {}), transitions: { ...(file.transitions ?? {}), [songId]: transition } };
}

/** The song swapped in for another goes into the next one the same way. */
export function keepTransition(file: SetlistFile, songId: string, newName: string): SetlistFile {
  const own = file.transitions?.[songId];
  return own ? { ...file, transitions: { ...file.transitions, [songIdFor(newName, 1)]: own } } : file;
}

/** What a song does at its STOP: its own choice, else the one for every song (Settings: When a song ends). */
export function endOfSongFor(file: SetlistFile, songId: string): EndOfSong {
  const own: Transition | undefined = file.transitions?.[songId];
  return own === 'link' ? 'next' : own === 'stop' ? 'stop' : file.settings.endOfSong;
}

/** Remember the tempo Live plays a song at, so the set length is right even with tempo automation. */
export function setSeenTempo(file: SetlistFile, songId: string, bpm: number): SetlistFile {
  if (!Number.isFinite(bpm) || bpm < 20 || bpm > 999) return file;
  const rounded = Math.round(bpm * 100) / 100;
  return { ...file, entries: file.entries.map((e) => (e.songId === songId ? { ...e, seenTempo: rounded } : e)) };
}

/** The sections taken out of a song (an empty list forgets them). */
export function setRemoved(file: SetlistFile, songId: string, list: RemovedSection[]): SetlistFile {
  const removed = { ...(file.removed ?? {}) };
  if (list.length) removed[songId] = list;
  else delete removed[songId];
  const out: SetlistFile = { ...file, removed };
  if (!Object.keys(removed).length) delete out.removed;
  return out;
}

/** The songs taken out of this set (an empty list forgets them). */
export function setRemovedSongs(file: SetlistFile, list: RemovedSong[]): SetlistFile {
  const out: SetlistFile = { ...file, removedSongs: list };
  if (!list.length) delete out.removedSongs;
  return out;
}

const place = (raw: unknown): SongPlace | null => {
  const p = raw as Partial<SongPlace> | null;
  if (!p || typeof p !== 'object' || typeof p.name !== 'string' || typeof p.start !== 'number' || !Number.isFinite(p.start)) return null;
  const end = typeof p.end === 'number' ? p.end : p.end === null ? Infinity : NaN; // JSON writes Infinity as null
  if (Number.isNaN(end)) return null;
  return { name: p.name, start: p.start, end, stopAtEnd: p.stopAtEnd !== false };
};

/** A saved removed song, or null when it isn't one. */
export function parseRemovedSong(raw: unknown): RemovedSong | null {
  const r = raw as Partial<RemovedSong> | null;
  if (!r || typeof r !== 'object' || typeof r.id !== 'string' || typeof r.name !== 'string' || typeof r.backup !== 'string') return null;
  const song = place(r.song);
  if (!song) return null;
  return { id: r.id, name: r.name, backup: r.backup, before: place(r.before), song, after: place(r.after), removedAt: typeof r.removedAt === 'string' ? r.removedAt : '' };
}

/** The songs joined at their Ending in this set (an empty list forgets them). */
export function setJoins(file: SetlistFile, joins: JoinRecord[]): SetlistFile {
  const out: SetlistFile = { ...file, joins };
  if (!joins.length) delete out.joins;
  return out;
}

/** A saved join, or null when it isn't one. */
export function parseJoin(raw: unknown): JoinRecord | null {
  const r = raw as Partial<JoinRecord> | null;
  if (!r || typeof r !== 'object' || typeof r.name !== 'string' || typeof r.backup !== 'string') return null;
  const { cut, stop, next } = r;
  if (!Number.isFinite(cut) || !Number.isFinite(stop) || !Number.isFinite(next) || !(cut! < stop! && stop! <= next!)) return null;
  return { name: r.name, backup: r.backup, cut: cut!, stop: stop!, next: next! };
}

/** The songs swapped in this set (an empty list forgets them). */
export function setSwaps(file: SetlistFile, swaps: SwapRecord[]): SetlistFile {
  const out: SetlistFile = { ...file, swaps };
  if (!swaps.length) delete out.swaps;
  return out;
}

/** A saved swap, or null when it isn't one. */
export function parseSwap(raw: unknown): SwapRecord | null {
  const r = raw as Partial<SwapRecord> | null;
  if (!r || typeof r !== 'object') return null;
  if (typeof r.id !== 'string' || typeof r.oldName !== 'string' || typeof r.newName !== 'string' || typeof r.backup !== 'string') return null;
  if (typeof r.start !== 'number' || !Number.isFinite(r.start) || !(r.next === null || (typeof r.next === 'number' && Number.isFinite(r.next)))) return null;
  return { id: r.id, oldName: r.oldName, newName: r.newName, backup: r.backup, start: r.start, next: r.next, stopAtEnd: r.stopAtEnd !== false, swappedAt: typeof r.swappedAt === 'string' ? r.swappedAt : '' };
}

/** A saved removed section, or null when it isn't one. */
export function parseRemoved(raw: unknown): RemovedSection | null {
  const r = raw as Partial<RemovedSection> | null;
  if (!r || typeof r !== 'object') return null;
  const num = (x: unknown) => typeof x === 'number' && Number.isFinite(x);
  if (typeof r.id !== 'string' || typeof r.name !== 'string' || typeof r.backup !== 'string' || !num(r.at) || !num(r.from) || !num(r.to)) return null;
  return { id: r.id, name: r.name, at: r.at!, from: r.from!, to: r.to!, backup: r.backup, removedAt: typeof r.removedAt === 'string' ? r.removedAt : '' };
}

export function setSettings(file: SetlistFile, patch: Partial<SetlistSettings>): SetlistFile {
  const settings = { ...file.settings };
  if (patch.endOfSong !== undefined) {
    if (!END_MODES.includes(patch.endOfSong)) throw new Error(`end-of-song mode must be one of ${END_MODES.join(', ')}`);
    settings.endOfSong = patch.endOfSong;
  }
  if (patch.noKeyTag !== undefined) {
    const words = String(patch.noKeyTag).split(',').map((w) => w.trim()).filter(Boolean);
    if (words.length === 0) throw new Error('list at least one word for tracks that should never be transposed');
    settings.noKeyTag = words.join(', ');
  }
  if (patch.sectionsTrack !== undefined) {
    settings.sectionsTrack = String(patch.sectionsTrack).trim();
  }
  if (patch.jumpBars !== undefined) {
    const bars = Number(patch.jumpBars);
    if (!JUMP_BARS.includes(bars)) throw new Error(`"Next section" can wait ${JUMP_BARS.join(', ')} bars`);
    settings.jumpBars = bars;
  }
  return { ...file, settings };
}

// ---- durations -------------------------------------------------------------

export function songSeconds(song: Song, bpm: number): number {
  return ((song.end - song.start) * 60) / bpm;
}

export interface SetlistRow extends SetlistEntry {
  missing: boolean;
  originalKey: string | null; // e.g. "G", from the locator name
  stopAtEnd: boolean; // ends at a STOP marker (false: plays straight on into the next song)
  playedKey: string | null; // originalKey once the key change waiting is in Live, e.g. "A
  start: number | null;
  end: number | null;
  sections: Song['sections'];
  seconds: number | null;
  removed: RemovedSection[]; // sections taken out (Session Builder), oldest first
  swappedFrom: SwapRecord | null; // the song this one was swapped in for (Session Builder), if remembered
}

/** `base`: the Transpose each song has in Live, which its marker's key counts already. */
export function setlistRows(file: SetlistFile, songs: Song[], liveTempo: number, base: (songId: string) => number = () => 0): { rows: SetlistRow[]; totalSeconds: number } {
  const byId = new Map(songs.map((s) => [s.id, s]));
  let total = 0;
  const rows = file.entries.map((entry): SetlistRow => {
    const song = byId.get(entry.songId);
    const removed = file.removed?.[entry.songId] ?? [];
    const swappedFrom = [...(file.swaps ?? [])].reverse().find((r) => r.newName === entry.name) ?? null;
    if (!song) return { ...entry, missing: true, stopAtEnd: true, originalKey: null, playedKey: null, start: null, end: null, sections: [], seconds: null, removed, swappedFrom };
    const seconds = songSeconds(song, entry.tempo ?? entry.seenTempo ?? liveTempo);
    total += seconds;
    const move = entry.semitones === null ? 0 : entry.semitones - base(entry.songId);
    const originalKey = song.key ? keyLabel(song.key, song.keyEnd) : null;
    const playedKey = song.key ? keyLabel(transposeKey(song.key, move), song.keyEnd && transposeKey(song.keyEnd, move)) : null;
    return { ...entry, missing: false, stopAtEnd: song.stopAtEnd, originalKey, playedKey, start: song.start, end: song.end, sections: song.sections, seconds, removed, swappedFrom };
  });
  return { rows, totalSeconds: total };
}

// ---- file I/O --------------------------------------------------------------

export function parseSetlistFile(text: string): SetlistFile {
  const data = JSON.parse(text) as Partial<SetlistFile>;
  if (!data || typeof data !== 'object' || !Array.isArray(data.entries)) throw new Error('setlist file has no "entries" list');
  const entries: SetlistEntry[] = data.entries
    .filter((e): e is SetlistEntry => !!e && typeof e.songId === 'string')
    .map((e) => ({
      songId: e.songId,
      name: typeof e.name === 'string' ? e.name : e.songId,
      tempo: safe(() => validateTempo(e.tempo)),
      semitones: safe(() => validateSemitones(e.semitones)),
      ...seen(e.seenTempo),
    }));
  let file: SetlistFile = { version: 1, entries, settings: { ...DEFAULT_SETTINGS } };
  const saved: Partial<SetlistSettings> = { ...(data.settings ?? {}) };
  if (saved.noKeyTag === '[nokey]') delete saved.noKeyTag; // the old default; use the new one
  for (const [k, v] of Object.entries(saved)) {
    try {
      file = setSettings(file, { [k]: v });
    } catch {
      // keep the default for anything invalid
    }
  }
  return file;
}

/** Only keep a remembered tempo when it is valid, so files without one stay unchanged. */
function seen(value: unknown): { seenTempo?: number } {
  const bpm = safe(() => validateTempo(value));
  return bpm === null ? {} : { seenTempo: bpm };
}

function safe<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch {
    return null;
  }
}

export async function loadSetlist(path: string): Promise<SetlistFile> {
  try {
    return parseSetlistFile(await fs.readFile(path, 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return emptySetlist();
    throw new Error(`could not read setlist ${path}: ${(err as Error).message}`);
  }
}

export async function saveSetlist(path: string, file: SetlistFile): Promise<void> {
  const tmp = `${path}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(file, null, 2) + '\n', 'utf8');
  await fs.rename(tmp, path); // atomic replace, so a crash never leaves half a file
}

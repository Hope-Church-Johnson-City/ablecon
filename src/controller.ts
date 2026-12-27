// Ties Live, the setlist file and the planning rules together. The web layer
// calls these methods and listens for "state", "position" and "notice".

import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { classify, detectStyle, parseLocators, type SectionClip } from './locators.ts';
import { barBeats, crossedEnd, endOfSongAction, flowsInto, linkArrived, LINK_AHEAD, type Link, liveTranspose, nextSectionJumpPoint, planKey, planTempo, sectionIndexAt, songAt, splitKeyPlan } from './planning.ts';
import * as setlist from './setlist.ts';
import * as store from './store.ts';
import { planPreset, presetFromTracks, presetKey } from './outputs.ts';
import { fadeAt, fadeMs, panicTargets, resumePoint, type PanicPhase, type PanicTarget } from './panic.ts';
import type { AudioTrackInfo } from './waveform.ts';
import { bleedTracks, type BleedTrack } from './bleed.ts';
import { decideKey, markerNamesRecording, newTranspose, parseKey, type PlanMatch, type ShepherdStatus } from './shepherd.ts';
import { keyLabel, keyName, moveKeyInName, splitKey, transposeKey } from './keys.ts';
import { changeOpenSet, putBackOpenSet, separateOpenSet, swapOpenSet, type OpenSet, type SeparateResult, sectionOpenSet, restoreOpenSet } from './arrange.ts';
import type { Change, RelayoutReport, SongSpan } from './relayout.ts';
import type { SectionEdit, SectionReport } from './sectionedit.ts';

/**
 * The Remote Script version this app expects (keep equal to SCRIPT_VERSION in
 * remote_script/Ablecon/handlers.py; a test checks this).
 */
export const EXPECTED_SCRIPT_VERSION = '1.8.0';

/** A Session Builder job's step: what it's doing and how far along it is (0..1). */
export type Step = (text: string, fraction: number) => void;
export interface BuilderProgress {
  title: string; // "Separating …", "Prepping …"
  step: string;
  fraction: number;
}

/** Key changes per request to Live (see applyOps): each batch answers well inside the 2 s Ablecon waits. */
const APPLY_BATCH = 20;
/** "the set" or the saved set's name, e.g. "Sunday 12 06 26". */
const setName = (file?: string) => (file ? `"${file.replace(/^.*\//, '').replace(/\.als$/, '')}"` : 'the set');

/** True when Live is running an older Ablecon Remote Script than this app needs. */
export function isOlderScript(running: string | null): boolean {
  if (!running) return false;
  const a = running.split('.').map(Number);
  const b = EXPECTED_SCRIPT_VERSION.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
  }
  return false;
}
import type { EndOfSong, Cue, JoinRecord, KeyOp, MixerTrack, OutputChoices, OutputPreset, Position, RemovedSection, RemovedSong, SetlistFile, SwapRecord, SetlistSettings, Song, TrackInfo, TrackOutput, TrackVolume } from './types.ts';

/** The parts of LiveClient the controller uses (so tests can pass a stub). */
export interface LiveLink extends EventEmitter {
  connected: boolean;
  liveVersion: string | null;
  scriptVersion?: string | null;
  call<T = unknown>(method: string, args?: Record<string, unknown>): Promise<T>;
}

export interface KeyStatus {
  semitones: number | null; // what Ablecon last set for this song
  pending: boolean; // some changes wait until Live stops
  warnings: string[];
  unwarped: string[]; // tracks Live can't transpose in this song, because Warp is off
  stuck: boolean; // nothing in the song could be moved, so it's still in the key it was in
  error: string | null;
}

export interface Notice {
  level: 'info' | 'warn' | 'error';
  text: string;
}

export interface ControllerEvents {
  state: [];
  position: [Position];
  notice: [Notice];
  songs: []; // the song list was read again from Live
}

const STOPPED: Position = { beats: 0, playing: false, tempo: 120, loop: { enabled: false, start: 0, length: 0 } };

/** How to go back to the saved set from before a change (see Controller.restoreSet). */
export interface SetBefore {
  file: string; // the set
  backup: string; // the set as it was, in its Backup folder
  written: string; // what the change wrote, to tell if it was saved again since
  setlist: SetlistFile; // what Ablecon had for the set before the change
}

const fingerprint = async (file: string): Promise<string | null> => {
  try {
    return createHash('sha256').update(await readFile(file)).digest('hex');
  } catch {
    return null;
  }
};

export class Controller extends EventEmitter<ControllerEvents> {
  private readonly live: LiveLink;
  private readonly setlistPath: string;
  file: SetlistFile = setlist.emptySetlist();
  songs: Song[] = [];
  parseWarnings: string[] = [];
  position: Position = { ...STOPPED };
  cuedId: string | null = null;
  keyStatus = new Map<string, KeyStatus>();
  private pendingKeys = new Set<string>();
  private flushing = false;
  private tempoSaving = new Set<string>();
  private oldScriptWarned = false;
  /** The song Live was stopped in (until playback starts again), and the stems muted so they don't ring into another song (src/bleed.ts). */
  private stoppedSong: Song | null = null;
  bleed: { tracks: BleedTrack[]; songId: string | null; song: string } | null = null;
  private scanning = false; // reading tempos at the markers
  private scanWanted = false; // a tempo read is waiting for Live to stop
  /** How long Live needs after moving the playhead before its tempo shows the automation. */
  scanSettleMs = 250;
  signature: [number, number] = [4, 4];
  /** A "next section" jump waiting for its bar line, if any. */
  pendingJump: { songId: string; sectionIndex: number; name: string; at: number; to: number } | null = null;
  private store: store.StoreFile = store.emptyStore();
  private setIndex = -1; // which stored setlist is open (-1: none yet)
  private tempoOverridden = false; // Ablecon set a tempo, so Live's tempo automation is overridden
  private restoreWarned = false;
  tracks: MixerTrack[] = [];
  /** The Transpose each song's stems have in Live (read from the clips; missing: not read or none). */
  liveTransposes = new Map<string, number>();
  /** Shepherd's plan for the open Live set (set by the server's ShepherdSync; null: none). */
  shepherdMatch: PlanMatch | null = null;
  shepherdStatus: () => ShepherdStatus | null = () => null;
  /** Songs Ablecon moved to Shepherd's key since this set was opened, and that key: the page's Shepherd label. */
  private shepherdMoved = new Map<string, string>();
  private shepherdWaiting = false; // keys from Shepherd wait until Live stops
  private shepherdFailed = new Map<string, string>(); // songs that couldn't be moved to this key of Shepherd's: not tried again every minute
  /** Separates two songs in the saved set and opens it again in Live (src/arrange.ts; tests stand in). */
  separateSet: (open: OpenSet, at: number, step?: Step, joined?: JoinRecord) => Promise<SeparateResult> =
    (open, at, step, joined) => separateOpenSet(open, at, { step, joined, sectionsTrack: this.file.settings.sectionsTrack, playing: () => this.position.playing });
  /** Song swaps in the saved set, opened again in Live (tests stand in). */
  swapSet: (open: OpenSet, songs: SongSpan[], k: number, source: Parameters<typeof swapOpenSet>[3], step?: Step) => Promise<{ file?: string; backup: string; opened?: boolean; copied: number }> =
    (open, songs, k, source, step) => swapOpenSet(open, songs, k, source, { step, playing: () => this.position.playing });
  /** A prepped song session on the MultiTracks drive, by its file (set by the server; null: not one). */
  findSession: (file: string) => Promise<{ file: string; song: string } | null> = async () => null;
  /** Putting back a removed song in the saved set, opened again in Live (tests stand in). */
  putBackSet: (open: OpenSet, songs: SongSpan[], source: Parameters<typeof putBackOpenSet>[2], step?: Step) => Promise<{ file?: string; backup: string; opened?: boolean }> =
    (open, songs, source, step) => putBackOpenSet(open, songs, source, { step, playing: () => this.position.playing });
  /** Section changes in the saved set, opened again in Live (tests stand in). */
  sectionSet: (open: OpenSet, edit: SectionEdit, songNames: string[], old: string | null, step?: Step) => Promise<{ file?: string; backup: string; opened?: boolean; report: SectionReport }> =
    (open, edit, songNames, old, step) => sectionOpenSet(open, edit, songNames, old, { step, playing: () => this.position.playing });
  /** Join, Move, Remove and gap changes in the saved set, opened again in Live (tests stand in). */
  changeSet: (open: OpenSet, songs: SongSpan[], change: Change, sectionsTrack: string, step?: Step) => Promise<{ file?: string; backup?: string; opened?: boolean; report: RelayoutReport }> =
    (open, songs, change, sectionsTrack, step) => changeOpenSet(open, songs, change, { sectionsTrack, step, playing: () => this.position.playing });
  /** Undoing a change of the saved set, opened again in Live (tests stand in). */
  restoreSetFile: (open: OpenSet, file: string, backup: string, step?: Step) => Promise<{ file?: string; backup?: string; opened?: boolean }> =
    (open, file, backup, step) => restoreOpenSet(open, file, backup, { step, playing: () => this.position.playing });
  /** The last change of the saved set, for undoing it (null: none, or it wasn't written). */
  lastSetChange: SetBefore | null = null;

  /** The last change, when Live didn't open the changed set: Live still shows the one from before. */
  private notOpened: { file: string; written: string } | null = null;

  /** Runs a change of the saved set, and notes how to go back to the set (and setlist) from before it. */
  private async rewriteSet<T extends { file?: string; backup?: string; opened?: boolean }>(title: string, job: (step: Step) => Promise<T>): Promise<T> {
    if (this.panicPhase !== 'idle') throw new Error('Oh CRAP! is still in use (the faders are down). Press it again to play on, then stop Live and try again.');
    const setlistWas = this.file;
    this.lastSetChange = null;
    const done = await this.withProgress(title, job).catch(async (err: Error) => {
      // "Save the set in Live" would be wrong now: that would write the set from before over the change.
      const was = this.notOpened;
      if (was && /in Live \(⌘S\)/.test(err.message) && (await fingerprint(was.file)) === was.written) {
        throw new Error(`Live still has the set from before the last change. Open ${setName(was.file)} again first (don't save the one that's open now), then try again.`);
      }
      throw err;
    });
    this.notOpened = null;
    if (done.file && done.backup) {
      const written = await fingerprint(done.file);
      if (written) this.lastSetChange = { file: done.file, backup: done.backup, written, setlist: setlistWas };
    }
    if (done.opened === false) {
      if (this.lastSetChange) this.notOpened = { file: this.lastSetChange.file, written: this.lastSetChange.written };
      // Live still shows the set from before: saved from there, it would go over the change.
      this.notice('error', `The set was changed, but Live didn't open it again. Open ${setName(done.file ?? '')} yourself, and don't save the one that's open now.`);
    }
    return done;
  }

  /** The saved set since a change: as the change left it, saved again since, or already as it was before. */
  async setSince(was: SetBefore): Promise<'same' | 'saved' | 'back'> {
    const now = await fingerprint(was.file);
    if (!now) throw new Error(`${setName(was.file)} isn't where it was any more, so this can't be undone`);
    if (now === await fingerprint(was.backup)) return 'back';
    return now === was.written ? 'same' : 'saved';
  }

  /**
   * Undo: the saved set exactly as it was before a change, and what Ablecon remembers about it (order,
   * sections and songs taken out, swaps, keys changed by hand). Settings and tempos stay as they are now.
   */
  restoreSet(was: SetBefore, what: string): Promise<void> {
    return this.run(async () => {
      if (this.position.playing) throw new Error('Stop Live first: undoing opens the set again.');
      const open = await this.openSet();
      const done = await this.rewriteSet(`Undoing: ${what}`, (step) => this.restoreSetFile(open, was.file, was.backup, step));
      const { removed, swaps, removedSongs, joins, handKeys } = was.setlist;
      const now = new Map(this.file.entries.map((e) => [e.songId, e]));
      await this.save({
        version: 1, settings: this.file.settings,
        entries: was.setlist.entries.map((e) => ({ ...e, ...(now.has(e.songId) ? { tempo: now.get(e.songId)!.tempo } : {}) })),
        ...(removed ? { removed } : {}), ...(swaps ? { swaps } : {}), ...(removedSongs ? { removedSongs } : {}),
        ...(joins ? { joins } : {}), ...(handKeys ? { handKeys } : {}),
        ...(this.file.transitions ? { transitions: this.file.transitions } : {}), // Ablecon's own, not in the set: as they are now
      });
      this.notice('info', `Undone: ${what}. Live is opening ${setName(done.file ?? was.file)} again, exactly as it was before.`);
    });
  }

  /** What Session Builder is doing now, for its progress bar (null: nothing). */
  builderProgress: BuilderProgress | null = null;
  private progressSent = 0;
  private progressTimer: ReturnType<typeof setTimeout> | null = null;

  /** Shows a Session Builder job's step on the progress bar (sent at most ~6 times a second). */
  showProgress(p: BuilderProgress | null): void {
    this.builderProgress = p;
    const now = Date.now();
    if (!p || p.fraction >= 1 || now - this.progressSent > 150) {
      if (this.progressTimer) clearTimeout(this.progressTimer);
      this.progressTimer = null;
      this.progressSent = now;
      this.emit('state');
    } else if (!this.progressTimer) {
      this.progressTimer = setTimeout(() => {
        this.progressTimer = null;
        this.progressSent = Date.now();
        this.emit('state');
      }, 150);
    }
  }

  /** Runs a Session Builder job with the progress bar showing its steps; cleared when it ends. */
  async withProgress<T>(title: string, job: (step: Step) => Promise<T>): Promise<T> {
    this.showProgress({ title, step: 'Starting', fraction: 0 });
    try {
      return await job((step, fraction) => this.showProgress({ title, step, fraction: Math.max(0, Math.min(1, fraction)) }));
    } finally {
      this.showProgress(null);
    }
  }
  masterOutput: TrackOutput | null = null; // where the master goes (null with an older Remote Script)
  masterVolume: TrackVolume | null = null; // the master fader (null with an older Remote Script)
  outputChoices: OutputChoices | null = null; // null until read, or with an older Remote Script
  private choicesFor = ''; // the track list the choices were read for
  private mixerRead = 0; // newest track-list read; older replies are dropped
  private queue: Promise<unknown> = Promise.resolve();

  constructor(live: LiveLink, setlistPath: string) {
    super();
    this.live = live;
    this.setlistPath = setlistPath;
    live.on('connection', (up: boolean) => {
      if (up) this.shepherdMoved.clear(); // Live started or opened a set: a song that's right now wasn't just changed
      if (up) void this.refresh().catch((err) => this.notice('error', `Could not read the Live set: ${err.message}`));
      this.emit('state');
    });
    live.on('changed', (what: string) => {
      if (what === 'cues') void this.refresh().catch(() => {});
      if (what === 'tracks') void this.refreshTracks().then(() => this.readTransposes()).catch(() => {});
    });
    live.on('position', (pos: Position) => this.onPosition(pos));
  }

  /** Something to tell whoever opens the page: the setlist file was damaged. */
  startWarning: string | null = null;

  async init(): Promise<void> {
    this.store = store.migrateKeys(await store.loadStore(this.setlistPath, (text) => { this.startWarning = text; }));
    this.file = store.activeSetlist(this.store, -1);
  }

  // ---- helpers ---------------------------------------------------------------

  /** Run commands one at a time so two button presses never interleave. */
  private run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => {});
    return next;
  }

  private notice(level: Notice['level'], text: string): void {
    this.emit('notice', { level, text });
  }

  private song(songId: string): Song {
    const song = this.songs.find((s) => s.id === songId);
    if (!song) throw new Error(`"${songId}" is not in the Live set (check its locator)`);
    return song;
  }

  private entry(songId: string) {
    return this.file.entries.find((e) => e.songId === songId) ?? null;
  }

  /** Keep `file` as the open set's setlist and write it (and song settings) to disk. */
  private async save(file: SetlistFile): Promise<void> {
    this.file = file;
    const next = store.commit(this.store, this.setIndex, file);
    this.store = next.store;
    this.setIndex = next.index;
    await store.saveStore(this.setlistPath, this.store);
    this.emit('state');
  }

  /** The Transpose a song has in Live, which the key in its marker counts already. */
  private transposeOf(songId: string): number {
    return this.liveTransposes.get(songId) ?? this.entry(songId)?.applied ?? 0;
  }

  /** Read the Transpose each song's stems have in Live (the marker's key counts it). False: it couldn't be read. */
  async readTransposes(): Promise<boolean> {
    if (!this.songs.length || !this.live.connected) return false;
    const end = Math.max(...this.songs.map((s) => s.end));
    let tracks: TrackInfo[];
    try {
      ({ tracks } = await this.live.call<{ tracks: TrackInfo[] }>('tracks', { start: 0, end }));
    } catch {
      return false; // an older Remote Script or a busy Live: try again next time
    }
    const next = new Map<string, number>();
    for (const song of this.songs) {
      const t = liveTranspose(song, tracks, this.file.settings.noKeyTag, this.file.settings.sectionsTrack);
      if (t !== null) next.set(song.id, t);
    }
    const same = next.size === this.liveTransposes.size && [...next].every(([id, t]) => this.liveTransposes.get(id) === t);
    this.liveTransposes = next;
    // Every stem is warped now: the song can be moved after all (not at the first one: the others would stay behind).
    let freed = false;
    for (const song of this.songs) {
      if (!this.keyStatus.get(song.id)?.stuck) continue;
      const { unwarped } = planKey(song, 0, tracks, this.file.settings.noKeyTag, this.file.settings.sectionsTrack);
      if (unwarped.length || !next.has(song.id)) continue;
      this.keyStatus.delete(song.id);
      freed = true;
    }
    if (!same || freed) this.emit('state');
    return true;
  }

  snapshot() {
    const { rows, totalSeconds } = setlist.setlistRows(this.file, this.songs, this.position.tempo, (id) => this.transposeOf(id));
    return {
      connected: this.live.connected,
      liveVersion: this.live.liveVersion,
      scriptVersion: this.live.scriptVersion ?? null,
      scriptOutdated: isOlderScript(this.live.scriptVersion ?? null),
      rows: rows.map((r) => {
        const transposed = r.semitones == null ? this.transposeOf(r.songId) : 0;
        return {
          ...r,
          key: this.keyStatus.get(r.songId) ?? null,
          liveTranspose: transposed || null, // the clips' Transpose in Live
          shepherdKey: this.shepherdKeyOf(r.songId),
          transition: this.transitionOf(r.songId), // how it ends: 'stop', 'link', 'flow' (no STOP) or 'continue'
          joinedTo: this.joinedTo(r.songId), // the song this one runs straight on from, if any
        };
      }),
      totalSeconds,
      warnings: this.parseWarnings,
      tracks: this.tracks,
      masterOutput: this.masterOutput,
      masterVolume: this.masterVolume,
      outputChoices: this.outputChoices,
      outputPresets: this.outputPresets.map((p) => ({ name: p.name, tracks: Object.keys(p.outputs).length })),
      removedSongs: (this.file.removedSongs ?? []).map((r) => ({ id: r.id, name: r.name, removedAt: r.removedAt })), // Session Builder's Put back
      builderProgress: this.builderProgress,
      settings: this.file.settings,
      cuedId: this.cuedId,
      position: this.position,
      pendingJump: this.pendingJump,
      shepherd: this.shepherdStatus() ? { ...this.shepherdStatus()!, waiting: this.shepherdWaiting } : null,
      barBeats: barBeats(this.signature),
      panic: { phase: this.panicPhase, resume: this.panicResume?.label ?? null },
    };
  }

  /** How a song ends, for the page. */
  private transitionOf(songId: string): 'stop' | 'link' | 'flow' | 'continue' | null {
    const song = this.songs.find((s) => s.id === songId);
    if (!song) return null;
    if (!song.stopAtEnd) return 'flow';
    const mode = setlist.endOfSongFor(this.file, songId);
    return mode === 'next' ? 'link' : mode;
  }

  /** Next playable setlist entry after `songId`, or null at the end. */
  nextSongId(songId: string): string | null {
    const ids = this.file.entries.map((e) => e.songId);
    for (let i = ids.indexOf(songId) + 1; i > 0 && i < ids.length; i++) {
      if (this.songs.some((s) => s.id === ids[i])) return ids[i];
    }
    return null;
  }

  // ---- reading Live ----------------------------------------------------------

  refresh(): Promise<void> {
    return this.run(async () => {
      this.linkUnavailable = false; // Live may have a newer script now
      const [cueReply, state] = await Promise.all([
        this.live.call<{ cues: Cue[]; songLength: number }>('cues'),
        this.live.call<Position>('state'),
      ]);
      this.position = { ...this.position, ...state };
      const sig = (state as { signature?: [number, number] }).signature;
      if (Array.isArray(sig) && sig.length === 2) this.signature = sig;
      // Tempo automation overridden before Ablecon started (or by an earlier
      // run): hand it back as soon as a song without its own tempo is chosen.
      if ((state as { automationOverridden?: boolean }).automationOverridden) this.tempoOverridden = true;
      const sectionClips = await this.readSectionClips(cueReply.cues, cueReply.songLength);
      const parsed = parseLocators(cueReply.cues, cueReply.songLength, sectionClips);
      this.songs = parsed.songs;
      this.parseWarnings = parsed.warnings;
      // The song Live was stopped in, if it's still there: in another set (or after a swap) its stems are gone.
      const was = this.stoppedSong;
      if (was) this.stoppedSong = this.songs.find((s) => s.id === was.id && Math.abs(s.start - was.start) < 1e-3 && Math.abs(s.end - was.end) < 1e-3) ?? null;
      if (this.songs.length > 0) {
        // Use the setlist kept for this Live set (or start one for a new set).
        const index = store.pickSet(this.store, this.songs);
        const base = index === this.setIndex && index >= 0 ? this.file : store.activeSetlist(this.store, index);
        this.setIndex = index;
        const { file } = setlist.reconcile(base, this.songs);
        await this.save(store.pruneMissing(store.withSongSettings(file, this.store), this.songs));
        if (this.cuedId && !this.songs.some((s) => s.id === this.cuedId)) this.cuedId = null;
      }
      // Read each song's tempo at its marker (from the set's tempo automation).
      await this.scanTempos();
      await this.refreshTracks();
      await this.readTransposes();
      await this.checkMarkers();
      this.emit('state');
      this.emit('songs');
    });
  }

  /** Clips on the sections track (by name, see Settings), or none if the set has no such track. */
  private async readSectionClips(cues: Cue[], songLength: number): Promise<SectionClip[]> {
    const wanted = this.file.settings.sectionsTrack.trim().toLowerCase();
    if (!wanted) return [];
    const end = Math.max(songLength, ...cues.map((c) => c.time)) + 1;
    const { tracks } = await this.live.call<{ tracks: TrackInfo[] }>('tracks', { start: 0, end });
    const track = tracks.find((t) => !t.isGroup && t.name.trim().toLowerCase() === wanted);
    return track ? track.clips.map((c) => ({ name: c.name, start: c.start })) : [];
  }

  /**
   * Re-read the track list and mute states. Mixer work skips the command
   * queue on purpose: a mute must not wait behind a slow key change.
   */
  async refreshTracks(): Promise<void> {
    // Moving a fader makes Live report a change many times a second: read once at a time, and
    // once more afterwards if anything changed meanwhile, rather than piling up reads.
    if (this.mixerBusy) {
      this.mixerAgain = true;
      return this.mixerBusy;
    }
    this.mixerBusy = (async () => {
      try {
        do {
          this.mixerAgain = false;
          await this.readMixer();
        } while (this.mixerAgain);
      } finally {
        this.mixerBusy = null;
      }
    })();
    return this.mixerBusy;
  }

  private mixerBusy: Promise<void> | null = null;
  private mixerAgain = false;

  private async readMixer(): Promise<void> {
    const read = ++this.mixerRead;
    const { tracks, master } = await this.live.call<{ tracks: MixerTrack[]; master?: { output: TrackOutput; volume?: TrackVolume | null } | null }>('mixer');
    if (read !== this.mixerRead) return;
    this.tracks = tracks;
    this.masterOutput = master?.output ?? null;
    this.masterVolume = master?.volume ?? null;
    // What each track's output can be set to only changes when tracks are added, removed or moved.
    const shape = tracks.map((t) => `${t.index}:${t.name}:${t.parents.join('/')}`).join('|');
    if (shape !== this.choicesFor) {
      try {
        const reply = await this.live.call<{ external: string | null; channels: string[]; tracks: Array<{ index: number; types: string[] }> }>('outputs');
        this.outputChoices = { external: reply.external, channels: reply.channels, types: Object.fromEntries(reply.tracks.map((t) => [t.index, t.types])) };
      } catch {
        this.outputChoices = null; // a Remote Script from before outputs (1.6.0)
      }
      this.choicesFor = shape;
    }
    this.emit('state');
  }

  // ---- PANIC ---------------------------------------------------------------------------------
  // Press 1 (playing): fade the song's stems out over 2 bars, stop, and get the next section ready.
  // Press 2: play that section and fade back in to the levels from before. Pressed while fading out:
  // fade straight back in and keep playing. If Live is started some other way while faded out, the
  // levels come back by themselves.

  panicPhase: PanicPhase = 'idle';
  private panicSaved: PanicTarget[] = []; // faders and their levels before the panic
  private panicNow = new Map<number, number>(); // where each fader is during a fade
  private panicResume: { songId: string; beats: number; label: string } | null = null;
  private panicCancel: (() => void) | null = null;
  private panicSelf = false; // Ablecon itself is starting or stopping Live for the panic
  /** For tests: how long a fade takes (otherwise 2 bars at the playing tempo). */
  panicFadeMs: number | null = null;
  fadeStepMs = 40;

  private panicMs(): number {
    return this.panicFadeMs ?? fadeMs(this.position.tempo, barBeats(this.signature));
  }

  private setPanic(phase: PanicPhase): void {
    this.panicPhase = phase;
    this.emit('state');
  }

  /** Move the panic faders to `to` (index → level) over `ms`. False if another fade took over. */
  private async panicFadeTo(to: Map<number, number>, ms: number): Promise<boolean> {
    this.panicCancel?.();
    let cancelled = false;
    this.panicCancel = () => (cancelled = true);
    const from = new Map(this.panicSaved.map((t) => [t.index, this.panicNow.get(t.index) ?? t.level]));
    const t0 = Date.now();
    for (;;) {
      if (cancelled) return false;
      const k = ms > 0 ? (Date.now() - t0) / ms : 1;
      await Promise.all(this.panicSaved.map((t) => {
        const value = fadeAt(from.get(t.index)!, to.get(t.index) ?? t.level, k);
        this.panicNow.set(t.index, value);
        return this.live.call('set_volume', { track: t.index, trackName: t.name, value }).catch(() => {});
      }));
      if (k >= 1) break;
      await new Promise((r) => setTimeout(r, this.fadeStepMs));
    }
    if (cancelled) return false;
    this.panicCancel = null;
    return true;
  }

  private async panicFadeIn(): Promise<void> {
    this.setPanic('fadingIn');
    const done = await this.panicFadeTo(new Map(this.panicSaved.map((t) => [t.index, t.level])), this.panicMs());
    if (done && this.panicPhase === 'fadingIn') {
      this.panicSaved = [];
      this.panicNow.clear();
      this.panicResume = null;
      this.setPanic('idle');
      void this.refreshTracks().catch(() => {});
    }
  }

  private async panicFadeOut(): Promise<void> {
    this.setPanic('fadingOut');
    const done = await this.panicFadeTo(new Map(this.panicSaved.map((t) => [t.index, 0])), this.panicMs());
    if (!done || this.panicPhase !== 'fadingOut') return;
    await this.panicStopAndCue();
  }

  /** Stop Live and leave the playhead at the start of the next section. */
  private async panicStopAndCue(): Promise<void> {
    const resume = this.panicResume;
    this.panicSelf = true;
    try {
      await this.run(async () => {
        if (this.position.playing) await this.markStopped();
        if (!resume) return;
        const here = songAt(this.songs, this.position.beats);
        if (resume.songId === here?.id) await this.live.call('jump', { beats: resume.beats });
        else await this.prepare(resume.songId, { jump: true, beats: resume.beats });
      });
    } finally {
      this.panicSelf = false;
    }
    this.setPanic('stopped');
  }

  async pressPanic(): Promise<void> {
    switch (this.panicPhase) {
      case 'idle': {
        if (!this.position.playing) {
          this.notice('info', 'Oh CRAP! works while Live is playing.');
          return;
        }
        const song = songAt(this.songs, this.position.beats);
        if (!song) {
          this.notice('warn', 'Live isn\'t in a song, so there\'s nothing for Oh CRAP! to fade.');
          return;
        }
        await this.refreshTracks();
        const { tracks } = await this.live.call<{ tracks: AudioTrackInfo[] }>('audio_clips', { start: song.start, end: song.end });
        const targets = panicTargets(song, tracks, this.tracks, this.file.settings.sectionsTrack);
        if (!targets.length) {
          this.notice('warn', 'Oh CRAP! needs the newer Remote Script, or couldn\'t find this song\'s stems to fade.');
          return;
        }
        const nextId = this.nextSongId(song.id);
        this.panicSaved = targets;
        this.panicNow = new Map(targets.map((t) => [t.index, t.level]));
        this.panicResume = resumePoint(song, this.position.beats, nextId ? this.song(nextId) : null);
        await this.panicFadeOut();
        return;
      }
      case 'fadingOut':
        // Pressed again while fading out: undo, fade back in, keep playing.
        await this.panicFadeIn();
        return;
      case 'stopped': {
        const resume = this.panicResume;
        this.panicSelf = true;
        try {
          if (resume) await this.run(() => this.startAt(resume.beats));
        } finally {
          this.panicSelf = false;
        }
        await this.panicFadeIn();
        return;
      }
      case 'fadingIn': {
        // Pressed while fading back in: panic again from where the playhead is now.
        const song = songAt(this.songs, this.position.beats);
        if (song) {
          const nextId = this.nextSongId(song.id);
          this.panicResume = resumePoint(song, this.position.beats, nextId ? this.song(nextId) : null);
        }
        await this.panicFadeOut();
        return;
      }
    }
  }

  /** Live started or stopped while a panic was under way, not by Ablecon's PANIC itself. */
  private panicOnTransport(prev: Position, pos: Position): void {
    if (this.panicSelf || this.panicPhase === 'idle') return;
    if (this.panicPhase === 'stopped' && pos.playing && !prev.playing) {
      // Played some other way while faded out: never leave the song silent. But Live reports the
      // position every tick, and a report sent just before PANIC stopped it can arrive just after,
      // still saying "playing": ask Live whether it really is playing before fading back in.
      void this.live.call<Position>('state').then((now) => {
        if (now.playing && this.panicPhase === 'stopped' && !this.panicSelf) void this.panicFadeIn();
        else if (!now.playing) this.position = { ...this.position, playing: false };
      }).catch(() => {});
    } else if (this.panicPhase === 'fadingOut' && !pos.playing && prev.playing) {
      // Stopped during the fade: finish the panic (next section ready, levels remembered).
      this.panicCancel?.();
      void this.panicStopAndCue();
    }
  }

  // ---- volume faders ----------------------------------------------------------------------

  /**
   * Move one channel's fader (index -1: the master) to Live's value (0..1; 0.85 is 0 dB). Skips
   * the command queue, like mutes, and takes effect at once, also while playing.
   */
  async setVolume(index: number, name: string, value: number): Promise<void> {
    if (!Number.isFinite(value)) throw new Error('A fader level must be a number.');
    if (index !== -1) {
      const track = this.tracks.find((t) => t.index === index);
      if (!track || track.name !== name) {
        void this.refreshTracks().catch(() => {});
        throw new Error(`Track "${name}" has moved or been renamed in Live; try again.`);
      }
    }
    let reply: { volume: TrackVolume | null };
    try {
      reply = await this.live.call('set_volume', { track: index, ...(index === -1 ? {} : { trackName: name }), value: Math.max(0, Math.min(1, value)) });
    } catch (err) {
      if (/unknown method/.test((err as Error).message)) {
        throw new Error('Faders need the newer Remote Script: choose File → Install Remote Script in Ableton Live…, then restart Live.');
      }
      throw err;
    }
    // Show the new level at once; Live's own report follows.
    this.mixerRead++;
    if (index === -1) this.masterVolume = reply.volume;
    else this.tracks = this.tracks.map((t) => (t.index === index ? { ...t, volume: reply.volume } : t));
    this.emit('state');
  }

  // ---- track outputs and output presets ---------------------------------------------

  get outputPresets(): OutputPreset[] {
    return this.store.outputPresets ?? [];
  }

  private async outputCall(args: Record<string, unknown>): Promise<void> {
    try {
      await this.live.call('set_output', args);
    } catch (err) {
      if (/unknown method/.test((err as Error).message)) {
        throw new Error('Changing outputs needs the newer Remote Script: choose File → Install Remote Script in Ableton Live…, then restart Live.');
      }
      throw err;
    }
  }

  /**
   * Route one track (index -1: the master) to an output. Like mutes, this skips the command
   * queue and takes effect at once, also while playing.
   */
  async setOutput(index: number, name: string, type: string, channel: string | null): Promise<void> {
    if (index !== -1) {
      const track = this.tracks.find((t) => t.index === index);
      if (!track || track.name !== name) {
        void this.refreshTracks().catch(() => {});
        throw new Error(`Track "${name}" has moved or been renamed in Live; try again.`);
      }
    }
    await this.outputCall({ track: index, ...(index === -1 ? {} : { trackName: name }), type, ...(channel ? { channel } : {}) });
    await this.refreshTracks();
  }

  private async savePresets(presets: OutputPreset[]): Promise<void> {
    this.store = { ...this.store, outputPresets: presets };
    await store.saveStore(this.setlistPath, this.store);
    this.emit('state');
  }

  /** Save the current outputs under a name (replacing a preset of the same name). */
  async saveOutputPreset(name: string): Promise<OutputPreset> {
    const clean = name.trim();
    if (!clean) throw new Error('Give the preset a name.');
    if (clean.length > 40) throw new Error('Keep the preset name under 40 characters.');
    if (!this.tracks.some((t) => t.output)) throw new Error('Outputs need the newer Remote Script: choose File → Install Remote Script in Ableton Live…, then restart Live.');
    const preset = presetFromTracks(clean, this.tracks, this.masterOutput, this.outputChoices?.external ?? null);
    const others = this.outputPresets.filter((p) => presetKey(p.name) !== presetKey(clean));
    await this.savePresets([...others, preset]);
    return preset;
  }

  async deleteOutputPreset(name: string): Promise<void> {
    await this.savePresets(this.outputPresets.filter((p) => presetKey(p.name) !== presetKey(name)));
  }

  /**
   * Set every track the preset names (and the master) to its saved output. Tracks it doesn't name
   * stay as they are. Returns how many changed and which couldn't be set.
   */
  async applyOutputPreset(name: string): Promise<{ changed: number; failed: string[] }> {
    const preset = this.outputPresets.find((p) => presetKey(p.name) === presetKey(name));
    if (!preset) throw new Error(`There's no output preset called "${name}".`);
    await this.refreshTracks();
    const changes = planPreset(preset, this.tracks, this.masterOutput, this.outputChoices?.external ?? null, (i) => this.outputChoices?.types[i]);
    let changed = 0;
    const failed: string[] = [];
    for (const c of changes) {
      try {
        await this.outputCall({ track: c.track, ...(c.track === -1 ? {} : { trackName: c.name }), type: c.type, ...(c.channel ? { channel: c.channel } : {}) });
        changed++;
      } catch (err) {
        if (/newer Remote Script/.test((err as Error).message)) throw err;
        failed.push(c.name);
      }
    }
    await this.refreshTracks();
    this.notice(failed.length ? 'warn' : 'info',
      failed.length
        ? `"${preset.name}": ${changed} output${changed === 1 ? '' : 's'} changed; couldn't set ${failed.join(', ')}.`
        : changed ? `"${preset.name}": ${changed} output${changed === 1 ? '' : 's'} changed.` : `"${preset.name}": outputs were already set.`);
    return { changed, failed };
  }

  /** Mute or unmute one track. `name` guards against the track list having changed. */
  async setMute(index: number, name: string, muted: boolean): Promise<void> {
    const track = this.tracks.find((t) => t.index === index);
    if (!track || track.name !== name) {
      void this.refreshTracks().catch(() => {});
      throw new Error(`Track "${name}" has moved or been renamed in Live; try again.`);
    }
    await this.live.call('mute', { track: index, trackName: name, muted });
    this.mixerRead++; // a read already in flight would be stale now
    this.tracks = this.tracks.map((t) => (t.index === index ? { ...t, muted } : t));
    this.emit('state');
  }

  /** Solo or unsolo one track. Like mutes, this skips the command queue. */
  async setSolo(index: number, name: string, soloed: boolean): Promise<void> {
    const track = this.tracks.find((t) => t.index === index);
    if (!track || track.name !== name) {
      void this.refreshTracks().catch(() => {});
      throw new Error(`Track "${name}" has moved or been renamed in Live; try again.`);
    }
    await this.mixerCall('solo', { track: index, trackName: name, soloed });
    // Soloing changes which other tracks are silent, so read them all back.
    await this.refreshTracks();
  }

  async clearSolos(): Promise<void> {
    await this.mixerCall('clear_solos', {});
    await this.refreshTracks();
  }

  private async mixerCall(method: string, args: Record<string, unknown>): Promise<void> {
    try {
      await this.live.call(method, args);
    } catch (err) {
      if (/unknown method/.test((err as Error).message)) {
        throw new Error('Solo needs the newer Remote Script: choose File → Install Remote Script in Ableton Live…, then restart Live.');
      }
      throw err;
    }
  }

  private onPosition(pos: Position): void {
    if (this.scanning) {
      // Ablecon itself is moving the playhead to read tempos: nothing to react to.
      this.position = pos;
      return;
    }
    const prev = this.position;
    this.position = pos;
    this.emit('position', pos);
    if (pos.playing !== prev.playing) this.panicOnTransport(prev, pos);
    if (prev.playing && !pos.playing) this.noteStopped(prev.beats);
    if (!prev.playing && pos.playing) void this.muteBleed(pos.beats); // Play in Live itself (Ablecon's own Play did it already)
    if (pos.playing && this.bleed && (songAt(this.songs, pos.beats)?.id ?? null) !== this.bleed.songId) void this.unmuteBleed();
    // Transpose changed in Live by hand is noticed when Live stops (Live doesn't report it).
    if (!pos.playing && prev.playing) void this.readTransposes();
    if (!pos.playing && prev.playing && this.shepherdWaiting) void this.applyShepherd(this.shepherdMatch).catch((err) => this.notice('error', err.message));
    if (!pos.playing && prev.playing && this.scanWanted) {
      void this.run(() => this.scanTempos()).catch((err) => this.notice('error', err.message));
    }
    const pj = this.pendingJump;
    if (pj) {
      const arrived = pos.beats >= pj.to - 0.5 && pos.beats < pj.to + 16;
      const abandoned = !pos.playing || pos.beats < prev.beats - 0.5 || pos.beats > pj.at + 4;
      if (arrived || abandoned) {
        this.pendingJump = null;
        this.emit('state');
      }
    }
    let wasIn = songAt(this.songs, prev.beats);
    let nowIn = songAt(this.songs, pos.beats);
    if (this.link && linkArrived(this.link, prev, pos)) this.linked();
    if (this.landing) {
      // Live jumps in a moment before the song's start: that moment belongs to no other song.
      const { song, from } = this.landing;
      if (pos.playing && pos.beats >= song.start - 2 && pos.beats < song.end) {
        wasIn = song;
        nowIn = song;
      }
      if (!pos.playing || pos.beats >= song.start || pos.beats < from) this.landing = null;
    }
    const action = endOfSongAction(prev, pos, wasIn, this.endMode(wasIn));
    if (nowIn) this.noteTempo(nowIn, pos);
    if (wasIn && !wasIn.stopAtEnd && crossedEnd(prev, pos, wasIn)) {
      this.onFlow(wasIn);
    } else if (nowIn && nowIn.id !== wasIn?.id) {
      // The playhead moved into a song some other way (a jump, Play, or in
      // Live itself): give it its tempo and, if playing, get the next song ready.
      void this.run(async () => {
        await this.applyTempo(nowIn.id);
        if (pos.playing) await this.prepareFlowNext(nowIn);
      }).catch((err) => this.notice('error', err.message));
    }
    if (action !== 'none' && wasIn) {
      // A song the user queued wins over the next one in the setlist.
      const queued = this.cuedId && this.cuedId !== wasIn.id && this.songs.some((s) => s.id === this.cuedId);
      const next = queued ? this.cuedId : this.nextSongId(wasIn.id);
      void this.run(async () => {
        if (action === 'stop') {
          await this.markStopped();
          if (next) await this.prepare(next, { jump: true });
        } else if (next) {
          await this.prepare(next, { jump: true });
        } else {
          await this.markStopped();
        }
      }).catch((err) => this.notice('error', err.message));
    }
    this.syncLink();
    if (!pos.playing && this.pendingKeys.size > 0 && !this.flushing) {
      this.flushing = true;
      void this.run(() => this.flushPendingKeys())
        .catch((err) => this.notice('error', err.message))
        .finally(() => (this.flushing = false));
    }
  }

  // ---- AutoLink: straight into the next song at a song's STOP -------------------------------------

  /** The jump into the next song that Live has been asked to make at this song's STOP. */
  private link: Link | null = null;
  /** Just jumped by a link: the song whose start is about to be reached. */
  private landing: { song: Song; from: number } | null = null;
  private linkBusy = false;
  private linkUnavailable = false; // an older Remote Script: jump once the STOP is reached instead

  /** What playback does at a song's STOP. While Oh CRAP! fades the song out, a song's own AutoLink waits. */
  private endMode(song: Song | null): EndOfSong {
    if (!song) return this.file.settings.endOfSong;
    if (this.panicPhase === 'fadingOut' && this.file.transitions?.[song.id] === 'link') return 'stop';
    return setlist.endOfSongFor(this.file, song.id);
  }

  /** The link that should be waiting in Live now, or null. */
  private wantedLink(): Link | null {
    const pos = this.position;
    if (!pos.playing || this.pendingJump || this.linkUnavailable || this.landing || this.panicPhase === 'fadingOut' || this.panicPhase === 'stopped') return null;
    const song = songAt(this.songs, pos.beats);
    if (!song?.stopAtEnd || this.endMode(song) !== 'next' || song.end - pos.beats > LINK_AHEAD) return null;
    // A loop that ends in this song comes round again: no leaving it.
    const loopEnd = pos.loop.start + pos.loop.length;
    if (pos.loop.enabled && loopEnd > pos.beats && loopEnd <= song.end + 1e-3) return null;
    const queued = this.cuedId && this.cuedId !== song.id ? this.songs.find((s) => s.id === this.cuedId) : undefined;
    const nextId = queued?.id ?? this.nextSongId(song.id);
    const next = nextId ? this.songs.find((s) => s.id === nextId) : undefined;
    return next ? { from: song.start, at: song.end, to: next.start, next: next.id } : null;
  }

  /** Keep Live's waiting jump as it should be: made ready some beats ahead, moved or taken back when something changes. */
  private syncLink(): void {
    const same = (a: Link | null, b: Link | null) => a === b || (!!a && !!b && a.at === b.at && a.to === b.to && a.next === b.next);
    if (this.linkBusy || same(this.wantedLink(), this.link)) return;
    this.linkBusy = true;
    void this.run(async () => {
      const next = this.wantedLink();
      // Its stems get their key now, while they aren't playing.
      if (next && !same(next, this.link) && (this.entry(next.next)?.semitones ?? null) !== null) await this.applyKey(next.next, { clipsOnly: true });
      const want = this.wantedLink(); // time has passed
      if (same(want, this.link)) return;
      const had = this.link;
      this.link = null;
      if (want) {
        // The next song starts right at the STOP: Live plays into it by itself.
        if (Math.abs(want.to - want.at) > 1e-3) await this.live.call('jump_at', { at: want.at, to: want.to });
        else if (had) await this.live.call('cancel_jump');
        this.link = want;
      } else if (had && !this.pendingJump) {
        await this.live.call('cancel_jump');
      }
    }).catch((err) => {
      // Too late for a jump on time, or an older script: at the STOP, Ablecon jumps itself.
      if (/unknown method/.test((err as Error).message)) this.linkUnavailable = true;
    }).finally(() => (this.linkBusy = false));
  }

  /** Live jumped: the next song is playing. */
  private linked(): void {
    const { next } = this.link!;
    this.link = null;
    const song = this.songs.find((s) => s.id === next);
    if (!song) return;
    this.landing = { song, from: song.start - 2 };
    void this.run(() => this.prepare(next, { jump: false })).catch((err) => this.notice('error', err.message));
  }

  /** Choose how a song ends in this set: 'stop' or 'link'. */
  setTransition(songId: string, transition: unknown): Promise<void> {
    return this.run(async () => {
      const song = this.song(songId);
      if (!song.stopAtEnd) throw new Error(`"${song.name}" runs straight into the next song: Session Builder's Separate puts a STOP between them.`);
      await this.save(setlist.setTransition(this.file, songId, transition));
    });
  }

  /**
   * Read every song's tempo at its marker. Live only reports the tempo at the
   * playhead, so while Live is stopped Ablecon moves the playhead to each
   * song's start, reads the tempo Live shows there (Song Tempo automation),
   * then puts the playhead back. Nothing plays. If Live is playing, this
   * waits until it stops. Runs inside the command queue.
   */
  private async scanTempos(): Promise<void> {
    if (this.songs.length === 0) return;
    if (this.position.playing) {
      this.scanWanted = true;
      return;
    }
    this.scanWanted = false;
    const origin = this.position.beats;
    this.scanning = true;
    let file = this.file;
    let complete = true;
    let back = false; // the playhead is where it was
    try {
      // An override would make every song read as that one tempo.
      if (this.tempoOverridden) await this.restoreTempo();
      for (const song of this.songs) {
        await this.live.call('jump', { beats: song.start });
        await new Promise((r) => setTimeout(r, this.scanSettleMs));
        const st = await this.live.call<Position>('state');
        if (st.playing) {
          complete = false; // someone pressed Play in Live: stop here
          break;
        }
        file = setlist.setSeenTempo(file, song.id, st.tempo);
      }
      if (complete) {
        await this.live.call('jump', { beats: origin });
        back = true;
        await new Promise((r) => setTimeout(r, this.scanSettleMs));
        // Back where it started: take Live's tempo there, not the last song's.
        const st = await this.live.call<Position>('state');
        this.position = { ...this.position, ...st, beats: origin };
      }
    } catch (err) {
      // Live stopped answering part of the way: don't leave the playhead at some other song.
      if (!this.position.playing) {
        if (!back) await this.live.call('jump', { beats: origin }).catch(() => {});
        this.position = { ...this.position, beats: origin };
      }
      throw err;
    } finally {
      this.scanning = false;
    }
    if (!complete) {
      this.scanWanted = true;
      return;
    }
    this.emit('position', this.position);
    await this.save(file);
    // Give the song at the playhead its own tempo again, if it has one.
    const here = songAt(this.songs, origin) ?? (this.cuedId ? this.songs.find((s) => s.id === this.cuedId) ?? null : null);
    if (here) await this.applyTempo(here.id);
  }

  /**
   * Remember the tempo Live reports near the start of a song. Sets often
   * change tempo with automation, so Live's current tempo says nothing about
   * the other songs; this keeps each song's running time right.
   */
  private noteTempo(song: Song, pos: Position): void {
    if (pos.beats < song.start || pos.beats - song.start > 16) return;
    // While a song's own tempo overrides the automation, Live's tempo says
    // nothing about this song's automated tempo.
    if (this.tempoOverridden) return;
    const entry = this.entry(song.id);
    if (!entry || this.tempoSaving.has(song.id)) return;
    if (entry.seenTempo != null && Math.abs(entry.seenTempo - pos.tempo) < 0.01) return;
    this.tempoSaving.add(song.id);
    void this.run(() => this.save(setlist.setSeenTempo(this.file, song.id, pos.tempo)))
      .catch(() => {})
      .finally(() => this.tempoSaving.delete(song.id));
  }

  /**
   * Playback ran off the end of a song that has no STOP marker. Keep playing:
   * into the following song, or into a song the user queued instead.
   */
  private onFlow(from: Song): void {
    const into = flowsInto(this.songs, from);
    const queued = this.cuedId && this.cuedId !== from.id && this.cuedId !== into?.id && this.songs.some((s) => s.id === this.cuedId) ? this.cuedId : null;
    void this.run(async () => {
      if (queued) {
        await this.prepare(queued, { jump: true });
      } else if (into) {
        this.cuedId = into.id;
        await this.applyTempo(into.id);
        await this.prepareFlowNext(into);
        this.emit('state');
      }
    }).catch((err) => this.notice('error', err.message));
  }

  /**
   * If `song` runs straight into another song (no STOP marker), transpose that
   * song's audio clips now, while they aren't playing. Pitch devices are left
   * for when the song is cued or started, because they affect every song.
   */
  private async prepareFlowNext(song: Song): Promise<void> {
    const next = flowsInto(this.songs, song);
    if (!next || (this.entry(next.id)?.semitones ?? null) === null) return;
    await this.applyKey(next.id, { clipsOnly: true });
  }

  // ---- tempo and key -----------------------------------------------------------

  /**
   * Give a song its tempo. A song with its own tempo overrides Live's tempo
   * (and with it any tempo automation, which Live does for the whole set). A
   * song without one hands tempo back to the set's automation, so a tempo
   * set for one song only lasts while that song plays.
   */
  private async applyTempo(songId: string): Promise<void> {
    const want = this.entry(songId)?.tempo ?? null;
    if (want === null) {
      if (this.tempoOverridden) await this.restoreTempo();
      return;
    }
    const bpm = planTempo(want, this.position.tempo);
    if (bpm === null) return;
    await this.live.call('tempo', { bpm });
    this.tempoOverridden = true;
    this.position = { ...this.position, tempo: bpm };
  }

  private async restoreTempo(): Promise<void> {
    try {
      await this.live.call('restore_tempo');
      this.tempoOverridden = false;
    } catch (err) {
      if (!/unknown method/.test((err as Error).message)) throw err;
      this.tempoOverridden = false; // don't ask again for every song
      if (!this.restoreWarned) {
        this.restoreWarned = true;
        this.notice('warn', 'To keep song tempos from spreading to other songs, update the Remote Script (File → Install Remote Script in Ableton Live…, then restart Live).');
      }
    }
  }

  /** Rename the marker that starts `song`, for a key `move` semitones away. Null when it names no key. */
  private async markerOp(song: Song, move: number): Promise<Extract<KeyOp, { kind: 'marker' }> | null> {
    if (!song.key || !move) return null;
    const { cues } = await this.live.call<{ cues: Cue[] }>('cues');
    const style = detectStyle(cues);
    const cue = cues.find((c) => {
      if (Math.abs(c.time - song.start) > 1e-3) return false;
      const { kind, label } = classify(c.name, style);
      return kind === 'song' && splitKey(label).title === song.name;
    });
    const to = cue && moveKeyInName(cue.name, move);
    if (!cue || !to) throw new Error(`the marker of "${song.name}" isn't where it was: press Refresh and try again`);
    return { kind: 'marker', time: cue.time, name: cue.name, to };
  }

  /**
   * Plan and apply the key for one song, holding back anything unsafe.
   * With clipsOnly, Pitch devices are not touched (or queued) at all.
   *
   * The clips move by the difference from where they are, and the song's marker gets the new key with
   * them: the set itself always says what key a song is in, on any computer, saved or not. If either
   * can't be done, what was done is put back, so the two never disagree.
   */
  private async applyKey(songId: string, opts: { clipsOnly?: boolean } = {}): Promise<void> {
    const semitones = this.entry(songId)?.semitones ?? null;
    if (semitones === null) return;
    const song = this.song(songId);
    const { noKeyTag, sectionsTrack } = this.file.settings;
    const { tracks } = await this.live.call<{ tracks: TrackInfo[] }>('tracks', { start: song.start, end: song.end });
    const from = liveTranspose(song, tracks, noKeyTag, sectionsTrack) ?? this.entry(songId)?.applied ?? 0;
    const plan = planKey(song, semitones, tracks, noKeyTag, sectionsTrack, from);
    let { now, later } = splitKeyPlan(plan, song, this.position);
    if (opts.clipsOnly) {
      now = now.filter((op) => op.kind === 'clip');
      later = later.filter((op) => op.kind === 'clip');
      if (plan.deviceOps.length > 0) {
        plan.warnings.push('Pitch devices change when this song is cued or started, not when playback runs into it from the song before.');
      }
    }
    // The marker moves with the clips; in a song without any, with its Pitch devices.
    const moves = semitones !== from && now.some((op) => op.kind === 'clip' || plan.clipOps.length === 0);
    const stuck = semitones !== from && !plan.clipOps.length && !plan.deviceOps.length && !plan.clipsInKey && !plan.devicesInKey;
    if (stuck) plan.warnings.push('Nothing in this song can be transposed.');
    const marker = moves ? await this.markerOp(song, semitones - from) : null;
    const errors: string[] = [];
    if (marker) errors.push(...(await this.applyOps([marker])).map((e) => (/unknown op kind/.test(e)
      ? 'the Remote Script in Live is older than this Ablecon (File → Install Remote Script in Ableton Live…, then restart Live)' : e)));
    if (!errors.length) {
      try {
        errors.push(...await this.applyOps(now));
      } catch (err) {
        errors.push((err as Error).message);
      }
      if (errors.length && marker) await this.putKeyBack(song, now, tracks, marker);
    }
    if (marker && !errors.length) {
      // Live reports the new name too; until then the page already shows it.
      const move = semitones - from;
      this.songs = this.songs.map((s) => (s.id !== songId || !s.key ? s
        : { ...s, key: transposeKey(s.key, move), ...(s.keyEnd ? { keyEnd: transposeKey(s.keyEnd, move) } : {}) }));
      if (this.liveTransposes.has(songId)) this.liveTransposes.set(songId, semitones);
    }
    if (later.length > 0) this.pendingKeys.add(songId);
    else this.pendingKeys.delete(songId);
    const done = !stuck && later.length === 0 && errors.length === 0 && !(opts.clipsOnly && plan.deviceOps.length);
    this.keyStatus.set(songId, {
      semitones: done ? semitones : this.keyStatus.get(songId)?.semitones ?? null,
      pending: later.length > 0,
      warnings: plan.warnings,
      unwarped: plan.unwarped,
      stuck,
      error: errors.length ? errors.join('; ') : null,
    });
    if (later.length > 0) this.notice('info', `Key for "${song.name}" will finish applying when Live stops.`);
    if (done) {
      // In Live, so there's nothing left to remember. Pitch devices are shared by every song, so a song
      // that uses them sets them each time it's cued (until it's back at 0).
      const devices = plan.deviceOps.length + plan.devicesInKey > 0;
      await this.save(setlist.setApplied(this.file, songId, devices && semitones !== 0 ? semitones : null));
      if (!devices || semitones === 0) this.liveTransposes.set(songId, semitones);
    }
    if (now.length) void this.readTransposes();
    if (errors.length) this.notice('error', `The key of "${song.name}" couldn't be changed: ${errors[0]}`);
    this.emit('state');
  }

  /** A key change that failed part of the way: the clips and the marker as they were. */
  private async putKeyBack(song: Song, ops: KeyOp[], tracks: TrackInfo[], marker: Extract<KeyOp, { kind: 'marker' }>): Promise<void> {
    const back = ops.flatMap((op): KeyOp[] => {
      const track = op.kind === 'marker' ? undefined : tracks.find((t) => t.index === op.track);
      if (op.kind === 'clip') {
        const pitch = track?.clips.find((c) => c.index === op.clip)?.pitch;
        return typeof pitch === 'number' ? [{ ...op, pitch }] : [];
      }
      if (op.kind === 'param') {
        const value = track?.pitchDevices.find((d) => d.index === op.device)?.params.find((p) => p.index === op.param)?.value;
        return typeof value === 'number' ? [{ ...op, value }] : [];
      }
      return [];
    });
    try {
      const failed = await this.applyOps([...back, { ...marker, name: marker.to, to: marker.name }]);
      if (failed.length) throw new Error(failed[0]);
    } catch (err) {
      this.notice('error', `Check "${song.name}" in Live: its key change stopped part of the way and couldn't be undone (${(err as Error).message}).`);
    }
  }

  /**
   * Sends key changes to Live in batches: Live takes a while to set each clip's Transpose, and a song cut
   * into hundreds of clips by section changes (282 on Christmas Eve's His Name Shall Be) took over the
   * 2 seconds Ablecon waits for an answer when sent as one request.
   */
  private async applyOps(ops: KeyOp[]): Promise<string[]> {
    const errors: string[] = [];
    for (let i = 0; i < ops.length; i += APPLY_BATCH) {
      const { results } = await this.live.call<{ results: Array<{ ok: boolean; error?: string }> }>('apply', { ops: ops.slice(i, i + APPLY_BATCH) });
      errors.push(...results.filter((r) => !r.ok).map((r) => r.error ?? 'unknown error'));
    }
    return errors;
  }

  private async flushPendingKeys(): Promise<void> {
    if (this.position.playing) return;
    // The cued song goes last: Pitch devices are shared by every song, so the
    // song about to play must be the one that sets them.
    const ids = [...this.pendingKeys].sort((a, b) => Number(a === this.cuedId) - Number(b === this.cuedId));
    for (const id of ids) {
      if (this.songs.some((s) => s.id === id)) await this.applyKey(id);
      else this.pendingKeys.delete(id);
    }
  }

  /** Make `songId` the cued song: set tempo and key, optionally move the playhead. */
  private async prepare(songId: string, opts: { jump: boolean; beats?: number }): Promise<void> {
    const song = this.song(songId);
    this.cuedId = songId;
    await this.applyTempo(songId);
    await this.applyKey(songId);
    if (opts.jump) {
      const beats = opts.beats ?? song.start;
      await this.live.call('jump', { beats });
      this.position = { ...this.position, beats };
    }
    await this.prepareFlowNext(song);
    this.emit('state');
  }

  // ---- commands from the UI ------------------------------------------------------

  play(): Promise<void> {
    return this.run(async () => {
      if (this.position.playing) return;
      await this.startAt(this.position.beats);
    });
  }

  /**
   * Start playback exactly at `beats`. Live's own Play starts from its start
   * marker and "continue" from where it last stopped, so neither follows the
   * playhead Ablecon moved; the Remote Script's play_from moves the start
   * marker first. A Remote Script from an older Ablecon lacks play_from: then
   * start and jump once Live reports it's playing (a moment of the wrong
   * audio can be heard, so the user is told to update the script).
   */
  private async startAt(beats: number): Promise<void> {
    if (!this.panicSelf) await this.muteBleed(beats); // Oh CRAP! is left exactly as it was (Jeremy)
    try {
      await this.live.call('play_from', { beats });
      this.position = { ...this.position, beats, playing: true }; // Live's report lags a tick
      this.panicStarted();
      return;
    } catch (err) {
      if (!/unknown method/.test((err as Error).message)) throw err;
    }
    if (!this.oldScriptWarned) {
      this.oldScriptWarned = true;
      this.notice('warn', 'Update the Remote Script (File → Install Remote Script in Ableton Live…, then restart Live) so songs start cleanly.');
    }
    const playing = this.waitForPlaying(1500);
    await this.live.call('continue');
    await playing;
    await this.live.call('jump', { beats });
    this.position = { ...this.position, beats, playing: true };
    this.panicStarted();
  }

  /** Ablecon started playback (Play, ▶, a Stream Deck button): never leave a panicked song silent. */
  private panicStarted(): void {
    if (!this.panicSelf && this.panicPhase === 'stopped') void this.panicFadeIn();
  }

  private waitForPlaying(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.live.off('position', check);
        resolve();
      };
      const check = (p: Position) => p.playing && done();
      const timer = setTimeout(done, ms);
      this.live.on('position', check);
    });
  }

  /** Move the playhead. Stopped, it counts as there at once (Live's report lags), so Play pressed right after starts there. */
  private async moveTo(beats: number): Promise<void> {
    await this.live.call('jump', { beats });
    if (this.position.playing) return;
    const was = songAt(this.songs, this.position.beats);
    this.position = { ...this.position, beats };
    // Live's report won't show the playhead coming into another song any more, so give it its tempo here.
    const song = songAt(this.songs, beats);
    if (song && song.id !== was?.id) await this.applyTempo(song.id);
  }

  stop(): Promise<void> {
    return this.run(async () => {
      await this.dropPendingJump();
      if (!this.position.playing) {
        // Stop while stopped: back to the start of the current song.
        const song = songAt(this.songs, this.position.beats) ?? (this.cuedId ? this.song(this.cuedId) : null);
        if (song) await this.moveTo(song.start);
        return;
      }
      await this.markStopped();
      // A song was queued while playing: stopping gets it ready.
      const here = songAt(this.songs, this.position.beats);
      if (this.cuedId && this.cuedId !== here?.id && this.songs.some((s) => s.id === this.cuedId)) {
        await this.prepare(this.cuedId, { jump: true });
      }
    });
  }

  /** For tests: stop without the queued-song handling of stop(). */
  markStoppedForTest(): Promise<void> {
    return this.run(() => this.markStopped());
  }

  /** Stop Live and treat it as stopped right away (the position update lags). */
  private async markStopped(): Promise<void> {
    await this.live.call('stop');
    const was = this.position;
    this.position = { ...this.position, playing: false };
    if (was.playing) this.noteStopped(was.beats);
  }

  /** Live stopped at `beats`: remember the song (its stems mustn't ring into another), unmute any we muted. */
  private noteStopped(beats: number): void {
    this.stoppedSong = this.panicSelf ? null : songAt(this.songs, beats) ?? null; // not Oh CRAP!'s own stop
    if (this.bleed) void this.unmuteBleed();
  }

  /**
   * Playback is starting at `beats`. If Live was stopped in another song whose stems run on to there
   * (a song that runs straight into the next, stopped part-way), mute those stems until Live stops or
   * playback moves into another song.
   */
  private async muteBleed(beats: number): Promise<void> {
    const stopped = this.stoppedSong;
    this.stoppedSong = null;
    if (!stopped || this.bleed || beats < stopped.start) return;
    const playing = songAt(this.songs, beats);
    if (playing?.id === stopped.id) return;
    try {
      const end = playing ? playing.end : stopped.end + 64;
      const { tracks } = await this.live.call<{ tracks: AudioTrackInfo[] }>('audio_clips', { start: stopped.start, end });
      const mute = bleedTracks(stopped, beats, playing, tracks, this.file.settings.sectionsTrack);
      if (!mute.length) return;
      this.bleed = { tracks: mute, songId: playing?.id ?? null, song: stopped.name };
      for (const t of mute) await this.live.call('mute', { track: t.index, trackName: t.name, muted: true });
      this.mixerRead++; // a read already in flight would be stale now
      const ids = new Set(mute.map((t) => t.index));
      this.tracks = this.tracks.map((t) => (ids.has(t.index) ? { ...t, muted: true } : t));
      this.notice('info', `Muted "${stopped.name}"'s stems (${mute.length}) so they don't ring into ${playing ? `"${playing.name}"` : 'what plays next'}. They come back on when Live stops or the next song starts.`);
      this.emit('state');
    } catch (err) {
      this.notice('warn', `Couldn't mute "${stopped.name}"'s stems: ${(err as Error).message}`);
    }
  }

  /** Unmutes the stems muteBleed muted. */
  private async unmuteBleed(): Promise<void> {
    const b = this.bleed;
    this.bleed = null;
    if (!b) return;
    const back: number[] = [];
    for (const t of b.tracks) {
      try {
        await this.live.call('mute', { track: t.index, trackName: t.name, muted: false });
        back.push(t.index);
      } catch (err) {
        this.notice('warn', `Couldn't turn "${t.name}" (${b.song}) back on: ${(err as Error).message}. Unmute it in Live.`);
      }
    }
    this.mixerRead++;
    const ids = new Set(back);
    this.tracks = this.tracks.map((t) => (ids.has(t.index) ? { ...t, muted: false } : t));
    this.emit('state');
  }

  /** Select a song. Stopped: the playhead moves there. Playing: it's queued. */
  cue(songId: string): Promise<void> {
    return this.run(async () => {
      if (this.position.playing) {
        const song = this.song(songId);
        this.cuedId = songId;
        await this.applyKey(songId); // only safe parts happen now
        this.notice('info', `"${song.name}" is up next.`);
        this.emit('state');
      } else {
        await this.prepare(songId, { jump: true });
      }
    });
  }

  /** Jump to a song (or one of its sections) and play. */
  start(songId: string, sectionIndex?: number): Promise<void> {
    return this.run(async () => {
      await this.dropPendingJump();
      const song = this.song(songId);
      const beats = sectionIndex === undefined ? song.start : this.sectionOf(song, sectionIndex).start;
      await this.prepare(songId, { jump: true, beats });
      if (!this.position.playing) await this.startAt(beats);
    });
  }

  /**
   * Go to the next section of the current song. Playing: wait for the
   * configured number of bar lines, then jump (the Remote Script does the
   * timing). Stopped: move there now.
   */
  nextSection(): Promise<void> {
    return this.run(async () => {
      const beats = this.position.beats;
      const song = songAt(this.songs, beats) ?? (this.cuedId ? this.song(this.cuedId) : null);
      if (!song) throw new Error('The playhead is not in a song.');
      const here = sectionIndexAt(song, beats);
      const nextIndex = here >= 0 ? here + 1 : song.sections.findIndex((s) => s.start > beats);
      const next = nextIndex >= 0 ? song.sections[nextIndex] : undefined;
      if (!next) throw new Error(`There is no section after this one in "${song.name}".`);
      if (!this.position.playing) {
        await this.moveTo(next.start);
        return;
      }
      const bars = this.file.settings.jumpBars;
      const at = nextSectionJumpPoint(beats, bars, barBeats(this.signature), next.start);
      if (at === null) {
        this.notice('info', `${next.name} starts within ${bars} bar${bars === 1 ? '' : 's'} anyway.`);
        return;
      }
      this.link = null; // Live keeps one waiting jump: this one takes its place
      try {
        await this.live.call('jump_at', { at, to: next.start });
      } catch (err) {
        if (/unknown method/.test((err as Error).message)) {
          throw new Error('Next section needs the newer Remote Script: choose File → Install Remote Script in Ableton Live…, then restart Live.');
        }
        throw err;
      }
      this.pendingJump = { songId: song.id, sectionIndex: nextIndex, name: next.name, at, to: next.start };
      this.emit('state');
    });
  }

  /** Cancel a waiting "next section" jump. */
  cancelJump(): Promise<void> {
    return this.run(() => this.dropPendingJump());
  }

  private async dropPendingJump(): Promise<void> {
    if (!this.pendingJump && !this.link) return;
    this.pendingJump = null;
    this.link = null;
    this.emit('state');
    try {
      await this.live.call('cancel_jump');
    } catch {
      // older script: nothing was scheduled there
    }
  }

  /** Move to a section; keep playing if Live is playing. */
  jumpToSection(songId: string, sectionIndex: number): Promise<void> {
    return this.run(async () => {
      await this.dropPendingJump();
      const song = this.song(songId);
      const section = this.sectionOf(song, sectionIndex);
      const current = songAt(this.songs, this.position.beats);
      if (current?.id === songId) await this.moveTo(section.start);
      else await this.prepare(songId, { jump: true, beats: section.start });
    });
  }

  /** Loop a section, or turn the loop off if that section is already looping. */
  toggleLoop(songId: string, sectionIndex: number): Promise<void> {
    return this.run(async () => {
      const section = this.sectionOf(this.song(songId), sectionIndex);
      const { loop } = this.position;
      const same = loop.enabled && Math.abs(loop.start - section.start) < 1e-3 && Math.abs(loop.length - (section.end - section.start)) < 1e-3;
      if (same) {
        await this.live.call('loop', { enabled: false });
        this.position = { ...this.position, loop: { ...loop, enabled: false } }; // Live's report lags a tick
        return;
      }
      await this.live.call('loop', { start: section.start, length: section.end - section.start, enabled: true });
      this.position = { ...this.position, loop: { enabled: true, start: section.start, length: section.end - section.start } };
      const inside = this.position.beats >= section.start && this.position.beats < section.end;
      if (!inside && !this.position.playing) await this.moveTo(section.start);
    });
  }

  loopOff(): Promise<void> {
    return this.run(async () => {
      await this.live.call('loop', { enabled: false });
      this.position = { ...this.position, loop: { ...this.position.loop, enabled: false } };
    });
  }

  private sectionOf(song: Song, index: number) {
    const section = song.sections[index];
    if (!section) throw new Error(`"${song.name}" has no section ${index + 1}`);
    return section;
  }

  // ---- setlist editing -------------------------------------------------------

  move(from: number, to: number): Promise<void> {
    return this.run(() => this.save(setlist.moveEntry(this.file, from, to)));
  }

  reorder(songIds: string[]): Promise<void> {
    return this.run(() => this.save(setlist.reorder(this.file, songIds)));
  }

  remove(songId: string): Promise<void> {
    return this.run(async () => {
      if (this.songs.some((s) => s.id === songId)) throw new Error('only songs missing from the Live set can be removed');
      await this.save(setlist.removeEntry(this.file, songId));
    });
  }

  setTempo(songId: string, tempo: unknown): Promise<void> {
    return this.run(async () => {
      await this.save(setlist.setTempo(this.file, songId, tempo));
      const current = songAt(this.songs, this.position.beats);
      if (!this.position.playing && (current?.id === songId || this.cuedId === songId)) await this.applyTempo(songId);
    });
  }

  /**
   * Shepherd's key for a song in the plan for this set, and whether the song is in it now: null when
   * the song isn't in the plan (or Shepherd has no key for it).
   */
  private shepherdKeyOf(songId: string): { key: string; set: boolean; moved: boolean; why: string | null; plan: string } | null {
    const found = this.shepherdMatch?.matches.get(songId);
    const target = parseKey(found?.key);
    if (!found || !target) return null;
    const d = decideKey(this.keyOf(songId), this.file.handKeys?.[songId] ?? null, found.key);
    const set = d.do === 'keep' && d.why === 'same';
    const why = set ? null : d.do === 'keep' ? d.why : this.shepherdWaiting ? 'waiting' : this.keyStatus.get(songId)?.stuck ? 'stuck' : this.shepherdFailed.has(songId) ? 'failed' : null;
    const p = this.shepherdMatch!.plan;
    // Moved there for Shepherd since the set was opened: the only songs the page labels "Shepherd".
    const now = this.keyOf(songId);
    const moved = set && !!now && this.shepherdMoved.get(songId) === keyName(now);
    return { key: keyName(target), set, moved, why, plan: [p.serviceType, p.title].filter(Boolean).join(': ') };
  }

  /** The key a song plays in: its marker's, plus a change that isn't in Live yet. */
  private keyOf(songId: string) {
    const key = this.songs.find((s) => s.id === songId)?.key ?? null;
    const to = this.entry(songId)?.semitones ?? null;
    return key && to !== null ? transposeKey(key, to - this.transposeOf(songId)) : key;
  }

  /**
   * Put the songs of Shepherd's plan for this set in Shepherd's keys. The key in a song's marker is the
   * key it plays in; where Shepherd has another, the song moves by the difference and its marker says so
   * (see decideKey in shepherd.ts, applyKey). Waits while Live plays and during Oh CRAP!.
   * `retry`: also the songs that couldn't be moved before.
   */
  applyShepherd(match: PlanMatch | null, retry = false): Promise<void> {
    this.shepherdMatch = match;
    return this.run(async () => {
      this.shepherdWaiting = !!match && (this.position.playing || this.panicPhase !== 'idle');
      if (!match || this.shepherdWaiting) {
        this.emit('state');
        return;
      }
      if (!(await this.checkMarkers())) {
        this.emit('state');
        return; // the next look at Shepherd tries again
      }
      if (retry) this.shepherdFailed.clear();
      // A song that couldn't be moved is tried again once its stems are warped (readTransposes), or when asked to.
      const stuck = (id: string) => !retry && !!this.keyStatus.get(id)?.stuck;
      if (this.songs.some((s) => stuck(s.id))) await this.readTransposes();
      const moves: Array<{ song: Song; move: number; key: string }> = [];
      for (const song of this.songs) {
        const planned = match.matches.get(song.id);
        if (!planned || !this.entry(song.id)) continue;
        const hand = this.file.handKeys?.[song.id] ?? null;
        const d = decideKey(this.keyOf(song.id), hand, planned.key);
        // Changed by hand before there was a plan: from now on it's kept against this key of Shepherd's.
        if (d.do === 'keep' && d.why === 'by-hand' && hand && hand.key === null) {
          await this.save(setlist.setHandKey(this.file, song.id, { ...hand, key: keyName(parseKey(planned.key)!) }));
        }
        if (d.do !== 'move' || stuck(song.id) || this.shepherdFailed.get(song.id) === d.key) continue;
        moves.push({ song, move: d.semitones, key: d.key });
      }
      if (!moves.length) {
        this.emit('state');
        return;
      }
      await this.readTransposes(); // from where the clips are now
      // The cued song last: Pitch devices are shared, so the song about to play must be the one that sets them.
      const cued = this.cuedId ?? songAt(this.songs, this.position.beats)?.id;
      moves.sort((a, b) => Number(a.song.id === cued) - Number(b.song.id === cued));
      const changed = new Map<string, string>();
      for (const { song, move, key } of moves) {
        const before = this.file;
        const was = keyLabel(this.keyOf(song.id)!);
        const to = newTranspose(this.entry(song.id)!.semitones ?? this.transposeOf(song.id), move);
        this.keyStatus.delete(song.id);
        this.pendingKeys.delete(song.id);
        await this.save(setlist.setHandKey(setlist.setSemitones(this.file, song.id, to), song.id, null));
        let failed = false;
        try {
          await this.applyKey(song.id, song.id === cued ? {} : { clipsOnly: true });
          failed = !!this.keyStatus.get(song.id)?.error;
        } catch (err) {
          failed = true;
          this.notice('error', `The key of "${song.name}" couldn't be changed: ${(err as Error).message}`);
        }
        if (this.keyStatus.get(song.id)?.stuck) {
          await this.save(before); // still in its old key: the page says why
        } else if (failed) {
          this.shepherdFailed.set(song.id, key);
          await this.save(before);
        } else {
          const now = this.keyOf(song.id);
          if (now) this.shepherdMoved.set(song.id, keyName(now));
          changed.set(song.id, `${song.name} ${was} → ${key}`);
        }
      }
      const list = this.songs.flatMap((s) => changed.get(s.id) ?? []); // in the set's order
      this.emit('state'); // the labels, then the message about them
      if (list.length) this.notice('info', `Keys from Shepherd: ${list.join(', ')}. Save the set in Live to keep them.`);
    });
  }

  /**
   * Markers Ablecon left behind when it moved the clips before 1.24.0 get the key the song has been
   * playing in since (markerNamesRecording). No clip is touched. Every time a set is read, not once per
   * set: a set closed without saving comes back with its old marker, and Shepherd's key would then be
   * counted from the wrong one (Here I Am To Worship, 12/27/26: moved down twice). Waits while Live plays.
   * False: it couldn't be looked at or put right, so no key may be counted from a marker yet.
   */
  private async checkMarkers(): Promise<boolean> {
    if (this.position.playing) return true;
    const old = (s: Song) => this.store.songs[s.id]?.old;
    if (!this.songs.some((s) => s.key && old(s))) return true;
    if (!(await this.readTransposes())) return false; // from where the clips are now
    for (const song of this.songs) {
      const mark = old(song);
      const now = this.liveTransposes.get(song.id);
      if (!mark || !song.key || now === undefined) continue;
      if (now === 0 && keyName(song.key) !== mark.from) {
        // Not moved, and in another key: a different recording, which the old note says nothing about.
        const { old: _old, ...rest } = this.store.songs[song.id];
        this.store = { ...this.store, songs: { ...this.store.songs, [song.id]: rest } };
        await this.save(this.file);
        continue;
      }
      const behind = markerNamesRecording(song.key, now, mark);
      if (!behind) continue;
      const op = await this.markerOp(song, behind);
      const [error] = op ? await this.applyOps([op]) : [];
      if (error) return false; // an older Remote Script: again next time
      const was = keyName(song.key);
      this.songs = this.songs.map((s) => (s.id === song.id ? { ...s, key: transposeKey(s.key!, behind), ...(s.keyEnd ? { keyEnd: transposeKey(s.keyEnd, behind) } : {}) } : s));
      this.notice('info', `The marker of "${song.name}" said ${was}, but its stems are in ${keyName(transposeKey(song.key, behind))}: the marker is put right. Save the set in Live to keep it.`);
    }
    return true;
  }

  /** The song that runs straight into this one (no STOP between them), by name. */
  private joinedTo(songId: string): string | null {
    const song = this.songs.find((s) => s.id === songId);
    if (!song) return null;
    return this.songs.find((s) => s.id !== songId && flowsInto(this.songs, s)?.id === songId)?.name ?? null;
  }

  /**
   * Separate a song from the one that runs into it: a STOP after the first, and this song and
   * everything after it later in the set (see src/arrange.ts). Only while Live is stopped, and only
   * when the saved set is exactly what's open in Live. Live then opens the set again.
   */
  /** What Live has open, for finding the saved set (Ablecon's own key changes allowed). */
  private async openSet(): Promise<OpenSet> {
    const { cues } = await this.live.call<{ cues: Cue[] }>('cues');
    const { tracks } = await this.live.call<{ tracks: TrackInfo[] }>('tracks', { start: 0, end: 1e9 });
    // Ablecon's own key changes don't count as unsaved changes: it applies them again on cue.
    const ableconPitch = (beats: number) => {
      const owner = this.songs.find((s) => beats >= s.start - 1e-6 && beats < s.end - 1e-6);
      return owner ? this.entry(owner.id)?.semitones ?? null : null;
    };
    return { cues, tracks, ableconPitch };
  }

  /**
   * Session Builder's other changes, in the saved set: join a song to the one before it, move it one
   * place earlier or later, remove it, or make the gap before it longer or shorter. Only while Live is
   * stopped; Live opens the set again afterwards.
   */
  changeSession(songId: string, what: 'join' | 'up' | 'down' | 'remove' | 'gapMore' | 'gapLess'): Promise<void> {
    return this.run(async () => {
      if (this.position.playing) throw new Error('Stop Live first: Session Builder opens the set again.');
      const song = this.song(songId);
      const songs = [...this.songs].sort((a, b) => a.start - b.start);
      const k = songs.findIndex((s) => s.id === songId);
      const change: Change =
        what === 'join' ? { do: 'join', song: k }
        : what === 'up' ? { do: 'move', song: k, by: -1 }
        : what === 'down' ? { do: 'move', song: k, by: 1 }
        : what === 'remove' ? { do: 'remove', song: k }
        : what === 'gapMore' ? { do: 'gap', song: k, beats: 4 }
        : what === 'gapLess' ? { do: 'gap', song: k, beats: -4 }
        : (() => { throw new Error(`unknown change "${what}"`); })();
      const spans = songs.map((s) => ({ name: s.name, start: s.start, end: s.end, stopAtEnd: s.stopAtEnd }));
      const open = await this.openSet();
      const prev = songs[k - 1]?.name;
      const said = {
        join: `"${song.name}" now runs straight on from "${prev}"`,
        up: `"${song.name}" moved one place earlier`,
        down: `"${song.name}" moved one place later`,
        remove: `"${song.name}" taken out of the set`,
        gapMore: `the gap before "${song.name}" is a bar longer`,
        gapLess: `the gap before "${song.name}" is a bar shorter`,
      }[what];
      const done = await this.rewriteSet(said.charAt(0).toUpperCase() + said.slice(1), (step) => this.changeSet(open, spans, change, this.file.settings.sectionsTrack, step));
      // A marker in the bars cut off (a note, a section's name) goes with them: never without saying so.
      const lost = what === 'join' || what === 'gapLess' ? done.report.locatorsRemoved.filter((l) => !/^(stop|--)$/i.test(l.trim())) : [];
      if (lost.length) this.notice('warn', `Taken out with the bars before "${song.name}": the marker${lost.length > 1 ? 's' : ''} ${lost.map((l) => `"${l}"`).join(', ')}.`);
      if (what === 'join' && done.report.joined && done.backup) {
        const joins = (this.file.joins ?? []).filter((j) => j.name !== prev);
        await this.save(setlist.setJoins(this.file, [...joins, { name: prev, backup: done.backup, ...done.report.joined }]));
      }
      if (what === 'remove' && done.backup) {
        // Remembered, so it can be put back where it was (from the set as it was).
        const rec: RemovedSong = {
          id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
          name: song.name, backup: done.backup, before: spans[k - 1] ?? null, song: spans[k], after: spans[k + 1] ?? null,
          removedAt: new Date().toISOString(),
        };
        await this.save(setlist.setRemovedSongs(this.file, [...(this.file.removedSongs ?? []), rec]));
      }
      this.notice('info', `Done: ${said}${what === 'remove' && done.backup ? ' (Ablecon remembers it: Put back in Session Builder brings it back)' : ''}. Live is opening ${setName(done.file)} again; the set as it was is in its Backup folder.`);
    });
  }

  /**
   * Session Builder's section changes, in the saved set: take section `index` out of a song (remembered,
   * so it can be put back), or add another copy of it after section `after`. Everything after moves up or
   * down. Only while Live is stopped; Live opens the set again afterwards.
   */
  changeSection(songId: string, what: 'remove' | 'repeat', index: number, after?: number): Promise<void> {
    return this.run(async () => {
      if (this.position.playing) throw new Error('Stop Live first: Session Builder opens the set again.');
      const song = this.song(songId);
      const section = this.sectionOf(song, index);
      const open = await this.openSet();
      const names = this.songLocatorNames(open);
      if (what === 'remove') {
        if (song.sections.length < 2) throw new Error(`"${section.name}" is the only section of "${song.name}"`);
        const edit: SectionEdit = { do: 'remove', from: section.start, to: section.end };
        const done = await this.rewriteSet(`Taking "${section.name}" out of "${song.name}"`, (step) => this.sectionSet(open, edit, names, null, step));
        const at = section.start - song.start;
        const length = section.end - section.start;
        const kept = (this.file.removed?.[songId] ?? []).map((r) => ({
          ...r, at: r.at > at + length - 1e-6 ? r.at - length : r.at > at ? at : r.at, first: r.at <= at + 1e-6,
        }));
        const rec: RemovedSection = {
          id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
          name: section.name, at, from: section.start, to: section.end, backup: done.backup, removedAt: new Date().toISOString(),
        };
        // Kept in the song's order: two taken out side by side go back at the same place, one after the other.
        const list = [...kept.filter((r) => r.first), rec, ...kept.filter((r) => !r.first)].map((r) => { const { first: _f, ...x } = r as RemovedSection & { first?: boolean }; return x; });
        await this.save(setlist.setRemoved(this.file, songId, list));
        this.notice('info', `Done: "${section.name}" taken out of "${song.name}", and everything after it moved up. Ablecon remembers it: Put back in Session Builder brings it back. Live is opening ${setName(done.file ?? '')} again; the set as it was is in its Backup folder.`);
        return;
      }
      const target = after === undefined ? null : song.sections[after];
      if (!target) throw new Error('say where the section goes');
      const edit: SectionEdit = { do: 'repeat', from: section.start, to: section.end, at: target.end };
      const done = await this.rewriteSet(`Adding another "${section.name}" to "${song.name}"`, (step) => this.sectionSet(open, edit, names, null, step));
      const at = target.end - song.start;
      const length = section.end - section.start;
      const moved = (this.file.removed?.[songId] ?? []).map((r) => ({ ...r, at: r.at > at + 1e-6 ? r.at + length : r.at }));
      if (moved.length) await this.save(setlist.setRemoved(this.file, songId, moved));
      this.notice('info', `Done: another "${section.name}" after "${target.name}" in "${song.name}", and everything after it moved down. Live is opening ${setName(done.file ?? '')} again; the set as it was is in its Backup folder.`);
    });
  }

  /**
   * Session Builder's Swap: song `songId` out, the prepped song session `file` in, where it was (see
   * src/swapsong.ts). Remembered, so it can be swapped back. Only while Live is stopped.
   */
  swapSong(songId: string, file: string): Promise<void> {
    return this.run(async () => {
      if (this.position.playing) throw new Error('Stop Live first: Session Builder opens the set again.');
      const song = this.song(songId);
      const session = await this.findSession(file);
      if (!session) throw new Error('That isn\'t a prepped song session on the MultiTracks drive.');
      const songs = [...this.songs].sort((a, b) => a.start - b.start);
      const k = songs.findIndex((s) => s.id === songId);
      const spans = songs.map((s) => ({ name: s.name, start: s.start, end: s.end, stopAtEnd: s.stopAtEnd }));
      const open = await this.openSet();
      const done = await this.rewriteSet(`Swapping "${song.name}" for "${session.song}"`, (step) => this.swapSet(open, spans, k, { session: session.file, title: session.song }, step));
      const rec: SwapRecord = {
        id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
        oldName: song.name, newName: session.song, backup: done.backup, start: song.start,
        next: songs[k + 1]?.start ?? null, stopAtEnd: song.stopAtEnd, swappedAt: new Date().toISOString(),
      };
      await this.save(setlist.keepTransition(setlist.setSwaps(this.file, [...(this.file.swaps ?? []), rec]), songId, session.song));
      this.notice('info', `Done: "${session.song}" is in the set where "${song.name}" was${done.copied ? ` (${done.copied} stems copied into the project)` : ''}. Ablecon remembers it: Swap back in Session Builder brings "${song.name}" back. Live is opening ${setName(done.file ?? '')} again; the set as it was is in its Backup folder.`);
    });
  }

  /** Swaps a song back for the one it replaced, exactly as it was (from the set kept in the Backup folder). */
  swapBack(songId: string): Promise<void> {
    return this.run(async () => {
      if (this.position.playing) throw new Error('Stop Live first: Session Builder opens the set again.');
      const song = this.song(songId);
      const rec = [...(this.file.swaps ?? [])].reverse().find((r) => r.newName === song.name);
      if (!rec) throw new Error(`Ablecon doesn't remember what "${song.name}" was swapped in for`);
      const songs = [...this.songs].sort((a, b) => a.start - b.start);
      const k = songs.findIndex((s) => s.id === songId);
      const spans = songs.map((s) => ({ name: s.name, start: s.start, end: s.end, stopAtEnd: s.stopAtEnd }));
      const then = [{ name: rec.oldName, start: rec.start, end: rec.next ?? Infinity, stopAtEnd: rec.stopAtEnd }];
      if (rec.next !== null) then.push({ name: '', start: rec.next, end: Infinity, stopAtEnd: true });
      const open = await this.openSet();
      const done = await this.rewriteSet(`Swapping "${song.name}" back for "${rec.oldName}"`, (step) => this.swapSet(open, spans, k, { backup: rec.backup, songs: then, index: 0, title: rec.oldName }, step));
      await this.save(setlist.keepTransition(setlist.setSwaps(this.file, (this.file.swaps ?? []).filter((r) => r !== rec)), songId, rec.oldName));
      this.notice('info', `Done: "${rec.oldName}" is back where "${song.name}" was, exactly as it was. Live is opening ${setName(done.file ?? '')} again; the set as it was is in its Backup folder.`);
    });
  }

  /** Puts back a song taken out with Remove, where it was, exactly as it was (from the Backup folder). */
  putBackSong(removedId: string): Promise<void> {
    return this.run(async () => {
      if (this.position.playing) throw new Error('Stop Live first: Session Builder opens the set again.');
      const rec = (this.file.removedSongs ?? []).find((r) => r.id === removedId);
      if (!rec) throw new Error('Ablecon doesn\'t remember that song any more');
      const songs = [...this.songs].sort((a, b) => a.start - b.start);
      const spans = songs.map((s) => ({ name: s.name, start: s.start, end: s.end, stopAtEnd: s.stopAtEnd }));
      const then = [rec.before, rec.song, rec.after].filter((x): x is NonNullable<typeof x> => !!x);
      const open = await this.openSet();
      const done = await this.rewriteSet(`Putting "${rec.name}" back`, (step) => this.putBackSet(open, spans, { backup: rec.backup, songs: then, index: rec.before ? 1 : 0, title: rec.name }, step));
      await this.save(setlist.setRemovedSongs(this.file, (this.file.removedSongs ?? []).filter((r) => r !== rec)));
      this.notice('info', `Done: "${rec.name}" is back in the set where it was, exactly as it was. Live is opening ${setName(done.file ?? '')} again; the set as it was is in its Backup folder.`);
    });
  }

  /** Forgets a removed song (it stays out). */
  forgetRemovedSong(removedId: string): Promise<void> {
    return this.run(() => this.save(setlist.setRemovedSongs(this.file, (this.file.removedSongs ?? []).filter((r) => r.id !== removedId))));
  }

  /** Forgets a swap (the new song stays). */
  forgetSwap(swapId: string): Promise<void> {
    return this.run(() => this.save(setlist.setSwaps(this.file, (this.file.swaps ?? []).filter((r) => r.id !== swapId))));
  }

  /** Puts back a section taken out earlier, where it was, from the set as it was (in the Backup folder). */
  putBackSection(songId: string, removedId: string): Promise<void> {
    return this.run(async () => {
      if (this.position.playing) throw new Error('Stop Live first: Session Builder opens the set again.');
      const song = this.song(songId);
      const list = this.file.removed?.[songId] ?? [];
      const rec = list.find((r) => r.id === removedId);
      if (!rec) throw new Error(`that section of "${song.name}" isn't remembered any more`);
      const at = song.start + rec.at;
      if (at > song.end + 1e-6) throw new Error(`"${song.name}" is shorter now than where "${rec.name}" was`);
      const open = await this.openSet();
      const edit: SectionEdit = { do: 'putBack', from: rec.from, to: rec.to, at };
      const done = await this.rewriteSet(`Putting "${rec.name}" back in "${song.name}"`, (step) => this.sectionSet(open, edit, this.songLocatorNames(open), rec.backup, step));
      const length = rec.to - rec.from;
      // Those that were behind it, at the same place too, now go behind it.
      const mine = list.indexOf(rec);
      const rest = list.flatMap((r, i) => (r === rec ? [] : [{ ...r, at: r.at > rec.at + 1e-6 || (i > mine && r.at > rec.at - 1e-6) ? r.at + length : r.at }]));
      await this.save(setlist.setRemoved(this.file, songId, rest));
      this.notice('info', `Done: "${rec.name}" is back in "${song.name}", where it was. Live is opening ${setName(done.file ?? '')} again; the set as it was is in its Backup folder.`);
    });
  }

  /** Forgets a removed section (it stays out). */
  forgetSection(songId: string, removedId: string): Promise<void> {
    return this.run(async () => {
      const list = this.file.removed?.[songId] ?? [];
      await this.save(setlist.setRemoved(this.file, songId, list.filter((r) => r.id !== removedId)));
    });
  }

  /** The names of the song locators in the open set (as written in Live, with their keys). */
  private songLocatorNames(open: OpenSet): string[] {
    // At a song's start, with its name in it (a section's locator can be there too: "Verse").
    return open.cues.filter((c) => this.songs.some((s) => Math.abs(c.time - s.start) < 1e-3 && c.name.includes(s.name))).map((c) => c.name);
  }

  /** `stop`: picked as Stop in the setlist, so the song before then stops, whatever was chosen for it earlier. */
  separate(songId: string, stop = false): Promise<void> {
    return this.run(async () => {
      if (this.position.playing) throw new Error('Stop Live first: separating songs opens the set again.');
      const song = this.song(songId);
      const before = this.joinedTo(songId);
      if (!before) throw new Error(`"${song.name}" doesn't run straight on from another song.`);
      const open = await this.openSet();
      const joined = this.file.joins?.find((j) => j.name === before); // its Ending comes back
      this.notice('info', `Separating "${before}" and "${song.name}"…`);
      const done = await this.rewriteSet(`Separating "${before}" and "${song.name}"`, (step) => this.separateSet(open, song.start, step, joined));
      const first = this.songs.find((s) => flowsInto(this.songs, s)?.id === songId);
      if (joined) await this.save(setlist.setJoins(this.file, this.file.joins!.filter((j) => j !== joined)));
      if (stop && first) await this.save(setlist.setTransition(this.file, first.id, 'stop'));
      const r = done.report;
      this.notice('info', `Separated: STOP after "${before}", and "${song.name}" and everything after it ${r.shift} beats later. Live is opening ${setName(done.file)} again; the set as it was is in its Backup folder.`);
    });
  }

  setKey(songId: string, semitones: unknown): Promise<void> {
    return this.run(async () => {
      const want = setlist.validateSemitones(semitones);
      // Where the song is already: nothing to change.
      const same = want === this.transposeOf(songId) && this.entry(songId)?.applied === undefined;
      let file = setlist.setSemitones(this.file, songId, same ? null : want);
      this.file = file;
      const key = this.keyOf(songId);
      const planned = parseKey(this.shepherdMatch?.matches.get(songId)?.key);
      // Shepherd's key at the time (or when it was last known): the change stays until that one changes.
      const against = planned ? keyName(planned) : this.file.handKeys?.[songId]?.key ?? null;
      // Stepped back to where it was, with no key of Shepherd's to hold it against: not a change at all.
      const hand = key && !(same && against === null) ? { key: against, to: keyName(key) } : null;
      file = setlist.setHandKey(file, songId, hand);
      await this.save(file);
      this.keyStatus.delete(songId);
      this.pendingKeys.delete(songId);
      this.emit('state');
    });
  }

  /** Apply a song's key now (the safe parts, if Live is playing). */
  applyKeyNow(songId: string): Promise<void> {
    return this.run(() => this.applyKey(songId));
  }

  // ---- simple commands for button boxes (Stream Deck via Companion) ----------

  /** Setlist song ids, in order, that are in the open Live set. */
  playableSongIds(): string[] {
    return this.file.entries.map((e) => e.songId).filter((id) => this.songs.some((s) => s.id === id));
  }

  /** The song "this song" buttons act on: the one playing (or under the playhead), else the cued one, else the first. */
  focusSongId(): string | null {
    const here = songAt(this.songs, this.position.beats);
    if (here) return here.id;
    if (this.cuedId && this.songs.some((s) => s.id === this.cuedId)) return this.cuedId;
    return this.playableSongIds()[0] ?? null;
  }

  /** Get the song after the current one ready (queued if Live is playing), like the page's Next song. */
  nextSong(): Promise<void> {
    const ids = this.playableSongIds();
    const base = this.focusSongId();
    const next = base ? ids[ids.indexOf(base) + 1] : ids[0];
    if (!next) return Promise.reject(new Error('This is the last song in the setlist.'));
    return this.cue(next);
  }

  /** Get the song before the current one ready. */
  previousSong(): Promise<void> {
    const ids = this.playableSongIds();
    const base = this.focusSongId();
    const i = base ? ids.indexOf(base) : -1;
    if (i <= 0) return Promise.reject(new Error('This is the first song in the setlist.'));
    return this.cue(ids[i - 1]);
  }

  private songNumber(n: number): string {
    const ids = this.playableSongIds();
    if (!Number.isInteger(n) || n < 1 || n > ids.length) throw new Error(`There is no song ${n} in the setlist (it has ${ids.length}).`);
    return ids[n - 1];
  }

  /** Cue setlist song number n (1 = first). */
  cueNumber(n: number): Promise<void> {
    try {
      return this.cue(this.songNumber(n));
    } catch (err) {
      return Promise.reject(err);
    }
  }

  /** Play setlist song number n from its start. */
  startNumber(n: number): Promise<void> {
    try {
      return this.start(this.songNumber(n));
    } catch (err) {
      return Promise.reject(err);
    }
  }

  private focusSong(): Song {
    const id = this.focusSongId();
    if (!id) throw new Error('No song is open.');
    return this.song(id);
  }

  /** Jump to section number n (1 = first) of the current song. */
  sectionNumber(n: number): Promise<void> {
    try {
      const song = this.focusSong();
      return this.jumpToSection(song.id, n - 1);
    } catch (err) {
      return Promise.reject(err);
    }
  }

  /** Loop (or stop looping) section number n of the current song. */
  loopNumber(n: number): Promise<void> {
    try {
      const song = this.focusSong();
      return this.toggleLoop(song.id, n - 1);
    } catch (err) {
      return Promise.reject(err);
    }
  }

  /** Play if stopped, stop if playing. */
  togglePlay(): Promise<void> {
    return this.position.playing ? this.stop() : this.play();
  }

  /** Find a track by its name (and optionally its group's name), ignoring case. */
  private trackByName(name: string, group = ''): MixerTrack {
    const n = name.trim().toLowerCase();
    const g = group.trim().toLowerCase();
    const matches = this.tracks.filter((t) => t.name.trim().toLowerCase() === n && (!g || (t.parents[0] ?? '').trim().toLowerCase() === g));
    if (matches.length === 0) throw new Error(`No track called "${name}"${group ? ` in "${group}"` : ''}.`);
    if (matches.length > 1) throw new Error(`More than one track is called "${name}"; also give its group's name.`);
    return matches[0];
  }

  /** Mute, unmute or toggle a track by name. */
  async muteByName(name: string, group: string, mode: 'on' | 'off' | 'toggle'): Promise<void> {
    const t = this.trackByName(name, group);
    await this.setMute(t.index, t.name, mode === 'toggle' ? !t.muted : mode === 'on');
  }

  /** Solo, unsolo or toggle a track by name. */
  async soloByName(name: string, group: string, mode: 'on' | 'off' | 'toggle'): Promise<void> {
    const t = this.trackByName(name, group);
    await this.setSolo(t.index, t.name, mode === 'toggle' ? !t.soloed : mode === 'on');
  }

  updateSettings(patch: Partial<SetlistSettings>): Promise<void> {
    return this.run(async () => {
      const before = this.file.settings.sectionsTrack;
      await this.save(setlist.setSettings(this.file, patch));
      if (this.file.settings.sectionsTrack !== before && this.live.connected) {
        void this.refresh().catch((err) => this.notice('error', err.message));
      }
    });
  }
}

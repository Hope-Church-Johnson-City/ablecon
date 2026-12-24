// Shared data shapes.

export interface Cue {
  name: string;
  time: number; // beats
}

export interface Section {
  name: string;
  start: number; // beats
  end: number; // beats
}

export interface Song {
  id: string; // stable key used by the setlist file
  name: string; // title, without a "(G)" key suffix
  key: { pitch: number; minor: boolean } | null; // original key written in the locator name
  start: number; // beats
  end: number; // beats
  stopAtEnd: boolean; // ends at a STOP/-- marker; otherwise playback runs on into whatever follows
  sections: Section[];
}

export interface SetlistEntry {
  songId: string;
  name: string; // last known song name, for display when the song goes missing
  tempo: number | null; // BPM, null = leave Live's tempo alone
  semitones: number | null; // -12..12, null = leave pitch alone
  seenTempo?: number | null; // tempo Live reported near the song's start (tempo automation), for timing
  shepherd?: ShepherdMark; // the key Ablecon last set from Shepherd (src/shepherd.ts)
}

/** What Ablecon last did for a song because of Shepherd's key for a service. */
export interface ShepherdMark {
  key: string; // Shepherd's key, e.g. "Bb"
  from: string; // the key the song was in then, e.g. "B"
  semitones: number; // the key change that gives Shepherd's key
  asked?: true; // made since 1.23.0, when Ablecon began asking before changing a key (see dropUnasked)
}

/** A key change Shepherd's plan asks for, waiting for a yes on the page (nothing is changed before). */
export interface KeyProposal {
  songId: string;
  name: string;
  recorded: string; // the key the stems were recorded in
  heard: boolean; // from the stems (false: from the locator's name)
  now: string; // the key it plays in now, and the change that gives it
  nowSemitones: number;
  to: string; // Shepherd's key, and the change that gives it
  semitones: number;
  locator: string | null; // the key in the locator's name
  locatorAgrees: boolean; // transposed in Live by hand, and the locator already names Shepherd's key
}

/** A section taken out of a song by Session Builder, remembered so it can be put back. */
export interface RemovedSection {
  id: string;
  name: string;
  at: number; // beats from the song's start: where it was taken out (where it goes back)
  from: number; // where it was in the set as it was (the backup), in beats
  to: number;
  backup: string; // the set as it was, kept in its Backup folder
  removedAt: string; // ISO time
}

/** A song's place in a set: its locator to its STOP (or the next song). */
export interface SongPlace {
  name: string;
  start: number;
  end: number;
  stopAtEnd: boolean;
}

/** A song taken out of the set by Session Builder's Remove, remembered so it can be put back. */
export interface RemovedSong {
  id: string;
  name: string;
  backup: string; // the set as it was before, kept in its Backup folder
  before: SongPlace | null; // in that set: the song before it,
  song: SongPlace; // the song itself,
  after: SongPlace | null; // and the song after it
  removedAt: string; // ISO time
}

/** A song swapped for another by Session Builder, remembered so it can be swapped back. */
export interface SwapRecord {
  id: string;
  oldName: string; // the song that was there (its name, as its locator gives it)
  newName: string; // the song put in
  backup: string; // the set as it was before the swap, kept in its Backup folder
  start: number; // where the old song started in that set, in beats
  next: number | null; // where the song after it started then (null: it was the last)
  stopAtEnd: boolean;
  swappedAt: string; // ISO time
}

export type EndOfSong = 'stop' | 'next' | 'continue';

export interface SetlistSettings {
  endOfSong: EndOfSong;
  noKeyTag: string; // comma-separated words; tracks whose names contain one are never transposed
  sectionsTrack: string; // name of the track whose clips mark sections
  jumpBars: number; // how many bar lines "Next section" waits for while playing (1, 2 or 4)
}

export interface SetlistFile {
  version: 1;
  entries: SetlistEntry[];
  settings: SetlistSettings;
  removed?: Record<string, RemovedSection[]>; // by song id: sections taken out of this set's songs
  swaps?: SwapRecord[]; // songs swapped for others in this set (newest last)
  removedSongs?: RemovedSong[]; // songs taken out of this set (newest last)
}

export interface Position {
  beats: number;
  playing: boolean;
  tempo: number;
  loop: { enabled: boolean; start: number; length: number };
}

// What the Remote Script's "tracks" method reports.
export interface ClipInfo {
  index: number;
  name: string;
  start: number;
  end: number;
  isAudio: boolean;
  warping: boolean | null;
  pitch: number | null;
}

export interface ParamInfo {
  index: number;
  name: string;
  value: number;
  min: number;
  max: number;
}

export interface PitchDeviceInfo {
  index: number;
  name: string;
  params: ParamInfo[];
}

export interface TrackInfo {
  index: number;
  name: string;
  parents: string[];
  isMidi: boolean;
  isAudio: boolean;
  isGroup: boolean;
  clips: ClipInfo[];
  pitchDevices: PitchDeviceInfo[];
}

export type KeyOp =
  | { kind: 'clip'; track: number; trackName: string; clip: number; start: number; pitch: number }
  | { kind: 'param'; track: number; trackName: string; device: number; param: number; value: number };

// What the Remote Script's "mixer" method reports for each track.
export interface MixerTrack {
  index: number;
  name: string;
  parents: string[]; // enclosing group names, innermost first
  isGroup: boolean;
  muted: boolean;
  soloed?: boolean; // missing with a Remote Script older than 1.2.0
  mutedViaSolo: boolean; // silent because another track is soloed
  output?: TrackOutput; // missing with a Remote Script older than 1.6.0
  volume?: TrackVolume | null; // missing with a Remote Script older than 1.7.0
}

/** A volume fader: Live's value (0..1; 0.85 is 0 dB, 1 is +6 dB) and the text Live shows ("-3.2 dB"). */
export interface TrackVolume {
  value: number;
  text: string | null;
}

/** Where a track's audio goes, by the names Live shows in "Audio To": a type ("Ext. Out", "Master",
 * "Group", …) and, for Ext. Out, the audio interface output ("1/2", "5", …). */
export interface TrackOutput {
  type: string | null;
  channel: string | null;
}

/** What outputs can be chosen: the interface's outputs, and each track's types by track index. */
export interface OutputChoices {
  external: string | null; // the type that means the audio interface (Live: "Ext. Out")
  channels: string[]; // its outputs
  types: Record<number, string[]>;
}

/** A saved set of outputs, by track name (lower case), plus the master's ("#master"). */
export interface OutputPreset {
  name: string;
  outputs: Record<string, { type: string; channel: string | null }>;
}

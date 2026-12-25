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
  key: { pitch: number; minor: boolean } | null; // the key written in the locator name: the key the song plays in
  keyEnd?: { pitch: number; minor: boolean }; // "(B-Db)": the key it ends in, for a song that changes key
  start: number; // beats
  end: number; // beats
  stopAtEnd: boolean; // ends at a STOP/-- marker; otherwise playback runs on into whatever follows
  sections: Section[];
}

export interface SetlistEntry {
  songId: string;
  name: string; // last known song name, for display when the song goes missing
  tempo: number | null; // BPM, null = leave Live's tempo alone
  // The Transpose the stems should have, -12..12. Null: as they are in the set, which is also how a key
  // change ends once it's in Live (the marker names the new key), except in songs with Pitch devices.
  semitones: number | null;
  applied?: number; // songs with Pitch devices: the change that's in Live, which the marker's key counts
  seenTempo?: number | null; // tempo Live reported near the song's start (tempo automation), for timing
}

/**
 * A song's key changed by hand in Ablecon while Shepherd has another: it stays until Shepherd's key
 * changes (see decideKey in shepherd.ts). Kept with the Live set.
 */
export interface HandKey {
  key: string | null; // Shepherd's key then, e.g. "Bb" (null: there was no plan to compare with)
  to: string; // the key chosen by hand, e.g. "A"
}

/** What versions before 1.24.0 kept with a song about Shepherd's key (see markerNamesRecording). */
export interface ShepherdMark {
  key: string;
  from: string; // the key the song counted from then
  semitones: number;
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

/** A song joined to the next one at its Ending (Session Builder): what was cut off is in `backup`, at these beats. */
export interface JoinRecord {
  name: string; // the first song
  backup: string; // the set as it was before, kept in its Backup folder
  cut: number; // where its Ending started
  stop: number; // its STOP
  next: number; // where the next song started
}

/** What happens at a song's STOP, chosen for that song: stop, or go straight into the next song (AutoLink). */
export type Transition = 'stop' | 'link';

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
  joins?: JoinRecord[]; // songs joined to the next one at their Ending in this set
  handKeys?: Record<string, HandKey>; // by song id: keys changed by hand in Ablecon
  shepherdMoved?: Record<string, string>; // by song id: the key Ablecon moved it to because Shepherd said so
  transitions?: Record<string, Transition>; // by song id, chosen for this set (missing: as Settings says)
  markersChecked?: true; // markers from before 1.24.0 were looked at (see markerNamesRecording)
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
  | { kind: 'marker'; time: number; name: string; to: string } // the song's marker gets the new key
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

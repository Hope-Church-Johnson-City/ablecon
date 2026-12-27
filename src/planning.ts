// Pure decisions: which tempo/key changes to make and when. No I/O here, so
// all of it is unit-tested without Live.

import type { EndOfSong, KeyOp, Position, Song, TrackInfo } from './types.ts';

// ---- tempo -----------------------------------------------------------------

/** The tempo to send to Live, or null when nothing needs to change. */
export function planTempo(entryTempo: number | null, liveTempo: number): number | null {
  if (entryTempo === null) return null;
  return Math.abs(entryTempo - liveTempo) < 0.005 ? null : entryTempo;
}

// ---- key -------------------------------------------------------------------

export interface KeyPlan {
  semitones: number;
  clipOps: KeyOp[]; // audio clips inside the song's range
  deviceOps: KeyOp[]; // Pitch devices on MIDI tracks (affect the whole timeline)
  clipsInKey: number; // warped clips already at the right pitch
  devicesInKey: number;
  unwarped: string[]; // tracks with a clip in the song that isn't warped: Live can't transpose it
  warnings: string[];
}

/** True when the track or one of its groups has any of the comma-separated words in its name. */
export function isTagged(track: Pick<TrackInfo, 'name' | 'parents'>, tags: string): boolean {
  const words = tags.split(',').map((w) => w.trim().toLowerCase()).filter(Boolean);
  return [track.name, ...track.parents].some((n) => words.some((w) => n.toLowerCase().includes(w)));
}

/**
 * The Transpose the song's stems have in Live: the most common one among the warped audio clips that
 * start in the song, on the tracks a key change would move (not groups, the Sections track or tracks
 * tagged like click and guide). Null when the song has no such clip.
 */
export function liveTranspose(song: Pick<Song, 'start' | 'end'>, tracks: TrackInfo[], noKeyTag: string, sectionsTrack = ''): number | null {
  const sectionsName = sectionsTrack.trim().toLowerCase();
  const count = new Map<number, number>();
  for (const track of tracks) {
    if (track.isGroup || isTagged(track, noKeyTag)) continue;
    if (sectionsName && track.name.trim().toLowerCase() === sectionsName) continue;
    for (const clip of track.clips) {
      if (!clip.isAudio || !clip.warping || typeof clip.pitch !== 'number') continue;
      if (clip.start < song.start || clip.start >= song.end) continue;
      count.set(clip.pitch, (count.get(clip.pitch) ?? 0) + 1);
    }
  }
  let best: number | null = null;
  for (const [pitch, n] of count) if (best === null || n > count.get(best)! || (n === count.get(best)! && Math.abs(pitch) < Math.abs(best))) best = pitch;
  return best;
}

/**
 * Work out every change needed to put `song` in `semitones`.
 * A clip belongs to a song when it starts inside the song's range. With `from` (the Transpose the song
 * has now), every clip moves by the difference, so one that's set apart from the others stays apart.
 */
export function planKey(song: Pick<Song, 'start' | 'end'>, semitones: number, tracks: TrackInfo[], noKeyTag: string, sectionsTrack = '', from: number | null = null): KeyPlan {
  const plan: KeyPlan = { semitones, clipOps: [], deviceOps: [], clipsInKey: 0, devicesInKey: 0, unwarped: [], warnings: [] };
  const sectionsName = sectionsTrack.trim().toLowerCase();
  for (const track of tracks) {
    if (track.isGroup || isTagged(track, noKeyTag)) continue;
    if (sectionsName && track.name.trim().toLowerCase() === sectionsName) continue; // marker clips, not music
    let midiClips = 0;
    for (const clip of track.clips) {
      const startsInside = clip.start >= song.start && clip.start < song.end;
      if (!clip.isAudio) {
        if (startsInside) midiClips++;
        continue;
      }
      // Clips are matched to songs by where they start. Stems often have a
      // tail that runs past the song's end: that clip belongs to the song it
      // starts in and is transposed as a whole, and the next song leaves it
      // alone. That's expected, so no warning is given for it.
      if (!startsInside) continue;
      if (!clip.warping) {
        if (!plan.unwarped.includes(track.name)) plan.unwarped.push(track.name);
        plan.warnings.push(`"${clip.name}" on ${track.name} is not warped and can't be transposed. Turn on Warp for it.`);
        continue;
      }
      const pitch = from === null || typeof clip.pitch !== 'number' ? semitones : clip.pitch + semitones - from;
      if (clip.pitch === pitch) {
        plan.clipsInKey++;
      } else {
        plan.clipOps.push({ kind: 'clip', track: track.index, trackName: track.name, clip: clip.index, start: clip.start, pitch });
      }
    }
    if (track.isMidi) {
      let controlled = 0;
      for (const device of track.pitchDevices) {
        const param = device.params.find((p) => p.name.toLowerCase() === 'pitch');
        if (!param) continue;
        controlled++;
        const value = Math.max(param.min, Math.min(param.max, semitones));
        if (param.value === value) {
          plan.devicesInKey++;
        } else {
          plan.deviceOps.push({ kind: 'param', track: track.index, trackName: track.name, device: device.index, param: param.index, value });
        }
      }
      if (controlled === 0 && midiClips > 0) {
        plan.warnings.push(`MIDI track ${track.name} has no Pitch device, so it was not transposed.`);
      }
    }
  }
  return plan;
}

/**
 * Decide which planned changes can be made right now. Nothing that is
 * currently sounding is touched:
 *  - stopped: everything is applied;
 *  - playing outside the song: its clips can change (they aren't playing),
 *    but Pitch devices wait, because they affect whatever is playing now;
 *  - playing inside the song: everything waits until Live stops.
 */
export function splitKeyPlan(plan: KeyPlan, song: Pick<Song, 'start' | 'end'>, pos: Pick<Position, 'beats' | 'playing'>): { now: KeyOp[]; later: KeyOp[] } {
  if (!pos.playing) return { now: [...plan.clipOps, ...plan.deviceOps], later: [] };
  const inside = pos.beats >= song.start && pos.beats < song.end;
  if (inside) return { now: [], later: [...plan.clipOps, ...plan.deviceOps] };
  return { now: plan.clipOps, later: plan.deviceOps };
}

// ---- position --------------------------------------------------------------

export function songAt<T extends Pick<Song, 'start' | 'end'>>(songs: T[], beats: number): T | null {
  return songs.find((s) => beats >= s.start && beats < s.end) ?? null;
}

export function sectionIndexAt(song: Song, beats: number): number {
  return song.sections.findIndex((s) => beats >= s.start && beats < s.end);
}

/** Beats in one bar (Live counts quarter notes). */
export function barBeats(signature: [number, number]): number {
  const [num, den] = signature;
  return num > 0 && den > 0 ? (num * 4) / den : 4;
}

/**
 * Where a "next section" jump happens: on the `bars`-th bar line after `beats`,
 * counting bars from the start of the arrangement. Returns null when the next
 * section starts by then anyway (nothing to jump over).
 */
export function nextSectionJumpPoint(beats: number, bars: number, bar: number, nextStart: number): number | null {
  const at = (Math.floor(beats / bar + 1e-9) + bars) * bar;
  return nextStart <= at + 1e-6 ? null : at;
}

/** How far the playhead may move past a song's end in one update and still count as "played through". */
const NATURAL_STEP_BEATS = 8;

/** True when playback ran off the end of `song` between two updates (not a jump, not looping, not stopped). */
export function crossedEnd(prev: Position | null, now: Position, song: Pick<Song, 'start' | 'end'> | null): boolean {
  if (!prev || !song || !prev.playing || !now.playing) return false;
  const wasInside = prev.beats >= song.start && prev.beats < song.end;
  return wasInside && now.beats >= song.end && now.beats - song.end < NATURAL_STEP_BEATS;
}

/**
 * What to do when playback runs off the end of a song. Only songs that end
 * at a STOP marker stop or jump; any other boundary is played straight through.
 */
export function endOfSongAction(prev: Position | null, now: Position, song: Pick<Song, 'start' | 'end' | 'stopAtEnd'> | null, mode: EndOfSong): 'none' | 'stop' | 'next' {
  if (!song?.stopAtEnd || mode === 'continue' || !crossedEnd(prev, now, song)) return 'none';
  return mode;
}

/** The song playback runs into after `song`, when no STOP marker ends it. */
export function flowsInto<T extends Pick<Song, 'start' | 'end' | 'stopAtEnd'>>(songs: T[], song: T): T | null {
  if (song.stopAtEnd) return null;
  return songs.find((s) => Math.abs(s.start - song.end) < 1e-6) ?? null;
}

// ---- AutoLink ----------------------------------------------------------------

/** A jump waiting in Live: at a song's STOP (`at`; the song starts at `from`), to the next song's start. */
export interface Link {
  from: number;
  at: number;
  to: number;
  next: string; // the next song's id
}

/** How many beats before a STOP Live is asked for the jump. */
export const LINK_AHEAD = 16;

/** Did Live make the jump? It lands a moment before the next song's start, so its first beat is on time. */
export function linkArrived(link: Link, prev: Pick<Position, 'beats'>, now: Pick<Position, 'beats' | 'playing'>): boolean {
  if (!now.playing || now.beats < link.to - 1.5 || now.beats >= link.to + 8) return false;
  return !(now.beats >= link.from && now.beats < link.at && now.beats >= prev.beats); // still playing the song before
}

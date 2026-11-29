// PANIC: fade the playing song out over 2 bars, stop, and get the next section ready; press again to
// play that section straight away and fade back in to the levels from before.
//
// What fades is the song's stems: the outermost group of every track with audio in the song (a
// multitrack set has one group per song), or the track itself when it isn't in a group. Click and
// guide (and the Sections track) keep going until Live stops, so the band keeps time.

import { isTagged } from './planning.ts';
import type { AudioTrackInfo } from './waveform.ts';
import type { MixerTrack, Song } from './types.ts';

export type PanicPhase = 'idle' | 'fadingOut' | 'stopped' | 'fadingIn';

export const PANIC_BARS = 2;

/** How long the fade takes: `bars` bars at the playing tempo. */
export function fadeMs(tempo: number, beatsPerBar: number, bars = PANIC_BARS): number {
  return ((bars * beatsPerBar * 60) / (tempo > 0 ? tempo : 120)) * 1000;
}

/** One fader PANIC moves, and the level it goes back to. */
export interface PanicTarget {
  index: number;
  name: string;
  level: number; // Live's fader value before the panic
}

/**
 * The faders that carry a song's stems: the outermost group of each track with audio in at least a
 * quarter of the song, or the track itself outside groups. Never click, guide or the Sections track.
 */
export function panicTargets(song: Pick<Song, 'start' | 'end'>, clips: AudioTrackInfo[], mixer: MixerTrack[], sectionsTrack: string): PanicTarget[] {
  const length = song.end - song.start;
  const out = new Map<number, PanicTarget>();
  for (const t of clips) {
    if (isTagged({ name: t.name, parents: t.parents }, 'click, guide')) continue;
    if (sectionsTrack.trim() && t.name.trim().toLowerCase() === sectionsTrack.trim().toLowerCase()) continue;
    const covered = t.clips.reduce((n, c) => n + Math.max(0, Math.min(c.end, song.end) - Math.max(c.start, song.start)), 0);
    if (covered < length * 0.25) continue;
    const outer = t.parents.length ? t.parents[t.parents.length - 1] : null;
    const fader = outer
      ? mixer.find((m) => m.isGroup && m.name === outer && m.parents.length === 0)
      : mixer.find((m) => m.index === t.index);
    if (!fader?.volume) continue;
    out.set(fader.index, { index: fader.index, name: fader.name, level: fader.volume.value });
  }
  return [...out.values()];
}

/** Where PANIC leaves the song ready: the start of the next section, else of the next song. */
export function resumePoint(
  song: Song,
  beats: number,
  nextSong: Song | null,
): { songId: string; beats: number; label: string } {
  const next = song.sections.find((s) => s.start > beats + 1e-6);
  if (next) return { songId: song.id, beats: next.start, label: next.name };
  if (nextSong) return { songId: nextSong.id, beats: nextSong.start, label: nextSong.name };
  return { songId: song.id, beats: song.start, label: song.name };
}

/** A fader's value at time t (0..1) of a fade from `from` to `to`. Straight along the fader. */
export function fadeAt(from: number, to: number, t: number): number {
  const k = Math.max(0, Math.min(1, t));
  return from + (to - from) * k;
}

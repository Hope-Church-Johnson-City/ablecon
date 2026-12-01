// Stems of a stopped song ringing into the next one (Jeremy, Sunday 11/29: a song that runs straight into
// the next was stopped part-way; the next song was cued and played, and the stopped song's stems, which
// run on under the next song's start, were heard too).
//
// When playback starts somewhere other than the song that was stopped, Ablecon mutes that song's stems
// that would sound there, and unmutes them when Live stops or playback moves into another song. Only a
// track whose clips there all belong to the stopped song is muted (never one the starting song plays on),
// and never Guide, click or Sections.

import { isTagged } from './planning.ts';
import type { Song } from './types.ts';
import type { AudioTrackInfo } from './waveform.ts';

const eps = 1e-6;

export interface BleedTrack {
  index: number;
  name: string;
}

/**
 * The stopped song's tracks to mute when playback starts at `beats` (in `playing`, the song there):
 * tracks with a clip that starts in the stopped song and is still sounding at `beats`, and no clip of
 * anything else while `playing` plays. `tracks` are the audio clips from the stopped song's start to the
 * end of `playing`.
 */
export function bleedTracks(
  stopped: Pick<Song, 'start' | 'end'>,
  beats: number,
  playing: Pick<Song, 'start' | 'end'> | null,
  tracks: AudioTrackInfo[],
  sectionsTrack: string,
): BleedTrack[] {
  if (beats >= stopped.start - eps && beats < stopped.end - eps) return []; // the stopped song itself
  const until = playing ? playing.end : Infinity;
  const out: BleedTrack[] = [];
  for (const t of tracks) {
    if (t.muted) continue; // already silent (and not ours to unmute)
    if (isTagged({ name: t.name, parents: t.parents }, 'click, guide')) continue;
    if (sectionsTrack.trim() && t.name.trim().toLowerCase() === sectionsTrack.trim().toLowerCase()) continue;
    const mine = (c: { start: number }) => c.start >= stopped.start - eps && c.start < stopped.end - eps;
    const rings = t.clips.some((c) => mine(c) && c.end > beats + eps);
    if (!rings) continue;
    const others = t.clips.some((c) => !mine(c) && c.end > beats + eps && c.start < until - eps);
    if (others) continue; // the starting song plays on this track too: leave it
    out.push({ index: t.index, name: t.name });
  }
  return out;
}

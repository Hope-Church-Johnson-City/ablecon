// Finding the prepped song session for a song in Cameron's email, on the MultiTracks drive. Downloads
// live in Songs/<Song>/[<Artist>/]<Song>-<Album>-<Key>-<bpm>bpm/ with MultiTrack.als and Jeremy's
// prepped session(s) next to it. The email's MultiTracks link names the artist, album and song, which
// picks the right download (a song can be there more than once, from different albums or in different
// keys); the email's title is the fallback.

import { promises as fs, existsSync } from 'node:fs';
import path from 'node:path';
import type { EmailSong } from './cameron.ts';

export interface Download {
  dir: string;
  song: string; // the folder under Songs
  artist: string | null; // the folder between, if any
  folder: string; // "<Song>-<Album>-<Key>-<bpm>bpm"
  key: string | null;
  sessions: string[]; // prepped sessions (.als other than MultiTrack.als), newest first
}

const norm = (s: string) => s.toLowerCase().normalize('NFKD').replace(/&/g, 'and').replace(/[^a-z0-9]/g, '');

export async function downloads(root: string): Promise<Download[]> {
  const songs = path.join(root, 'Songs');
  const out: Download[] = [];
  const walk = async (dir: string, depth: number) => {
    if (depth > 5) return;
    for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (!e.isDirectory() || e.name.startsWith('.') || ['MultiTracks', 'Backup', 'Samples', 'Ableton Project Info'].includes(e.name)) continue;
      const d = path.join(dir, e.name);
      if (!existsSync(path.join(d, 'MultiTrack.als'))) {
        await walk(d, depth + 1);
        continue;
      }
      const parts = path.relative(songs, d).split(path.sep);
      const files = (await fs.readdir(d)).filter((f) => f.endsWith('.als') && !f.startsWith('.') && f !== 'MultiTrack.als');
      const timed = await Promise.all(files.map(async (f) => ({ f: path.join(d, f), t: (await fs.stat(path.join(d, f))).mtimeMs })));
      out.push({
        dir: d,
        song: parts[0],
        artist: parts.length > 2 ? parts[parts.length - 2] : null,
        folder: e.name,
        key: /-([A-G][b#]?m?)-[\d.]+bpm$/.exec(e.name)?.[1] ?? null,
        sessions: timed.sort((a, b) => b.t - a.t).map((x) => x.f),
      });
    }
  };
  await walk(songs, 0);
  return out;
}

export interface Match {
  download: Download | null;
  session: string | null;
  sure: boolean; // the link's song and album (or artist) agree
  why: string;
  choices: Download[]; // when not sure: the prepped downloads it could be, best first, for Jeremy to choose from
}

/**
 * Is the download this very song? Its folder's song part (what comes before the album) must be the
 * link's song or the email's title, not just start with it or have it as the album: "Worthy" isn't
 * "Worthy Of More", and "Psalm 23" isn't "Psalm 46". What's in brackets doesn't have to agree.
 */
function sameSong(song: Pick<EmailSong, 'title' | 'link'>, d: Download): boolean {
  const forms = (s: string) => [norm(s), norm(s.replace(/\([^)]*\)/g, ' '))].filter(Boolean);
  const names = new Set([song.title, ...(song.link ? [song.link.song, song.link.song.replace(/ 1$/, '')] : [])].flatMap(forms));
  const parts = d.folder.replace(/-([A-G][b#]?m?)-[\d.]+bpm$/, '').split('-');
  return parts.some((_, i) => forms(parts.slice(0, i + 1).join('-')).some((f) => names.has(f)));
}

/** The download (and prepped session) for an email song. */
export function matchSong(song: Pick<EmailSong, 'title' | 'link'>, all: Download[]): Match {
  const link = song.link;
  const title = norm(song.title.replace(/\s*\/\s*/g, ' '));
  const scored = all.map((d) => {
    const folder = norm(d.folder.replace(/-([A-G][b#]?m?)-[\d.]+bpm$/, ''));
    const top = norm(d.song);
    let s = 0;
    if (link) {
      const ls = norm(link.song.replace(/ \d+$/, '')); // MultiTracks adds " 1" to some song names
      const album = norm(link.album);
      if (folder.startsWith(ls) || folder.includes(ls)) s += 4;
      else if (ls.startsWith(top) || top.startsWith(ls)) s += 2;
      // The album is what comes after the song's name in the folder ("Living Hope-Living Hope-D-72").
      const rest = folder.startsWith(ls) ? folder.slice(ls.length) : folder.startsWith(top) ? folder.slice(top.length) : folder;
      if (rest === album) s += 3;
      else if (rest.includes(album)) s += 2;
      if (d.artist && norm(d.artist) === norm(link.artist)) s += 1;
    }
    if (top === title || folder.startsWith(title)) s += 2;
    else if (title.length > 4 && (top.startsWith(title) || title.startsWith(top))) s += 1;
    return { d, s };
  }).filter((x) => x.s >= 2).sort((a, b) => b.s - a.s || b.d.sessions.length - a.d.sessions.length);
  const best = scored[0];
  if (!best) return { download: null, session: null, sure: false, why: 'no download on the drive matches this song', choices: [] };
  const tie = scored.filter((x) => x.s === best.s && x.d.sessions.length > 0);
  const sure = best.s >= 6 && tie.length <= 1 && sameSong(song, best.d);
  const why = !best.d.sessions.length ? `${best.d.folder} isn't prepped yet`
    : tie.length > 1 ? `more than one download fits: ${tie.map((x) => x.d.folder).join(', ')}`
      : !sure ? `the link doesn't quite match ${best.d.folder}` : '';
  const choices = sure && best.d.sessions.length ? [] : scored.filter((x) => x.d.sessions.length && (x.d === best.d || sameSong(song, x.d))).slice(0, 6) // not other songs of the album
    .map((x) => x.d);
  return { download: best.d, session: best.d.sessions[0] ?? null, sure, why, choices };
}

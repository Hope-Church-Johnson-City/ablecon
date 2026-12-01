// Reading Cameron's set email (the worship pastor's monthly email to Jeremy): one heading per service,
// then the numbered songs, each "Title (Key)" with an optional note after a comma or full stop, and its
// MultiTracks link on the next line:
//
//   Sunday, December 6
//   1. Angels (Glory to God) (F#)
//   https://www.multitracks.com/songs/Phil-Wickham/Hallelujah!-It's-Christmas!/Angels-(Glory-To-God)/
//   3. He Who Is To Come (B), fade into next song
//   Thursday, December 24: Christmas Eve
//
// Notes "fade into next song" / "go straight into next song" make the song run into the next ("flow");
// "stop at the end of the song" or no note is a STOP. Anything else (e.g. "fade the tracks out early")
// the builder doesn't do: it's passed on for Jeremy to do by hand.

export interface EmailSong {
  title: string;
  key: string;
  note: string;
  after: 'stop' | 'flow';
  flag: string | null; // a note the builder doesn't act on
  link: { artist: string; album: string; song: string; url: string } | null;
}

export interface EmailService {
  heading: string; // "Sunday, December 6"
  name: string; // "Sunday 12 06 26", "Christmas Eve 12 24 26"
  date: string; // "2026-12-06"
  songs: EmailSong[];
}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const HEADING = /^(monday|tuesday|wednesday|thursday|friday|saturday|sunday),?\s+([a-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?\s*(?:[:\-–—]\s*(.+?))?\s*$/i;
const SONG = /^\s*(\d+)[.)]\s+(.+)\s+\(\s*([A-G][b#♭♯]?\s*(?:m|min|minor)?)\s*\)\s*(?:[,.;:\-–—]\s*(.*?))?\s*$/i;
const FLOW = /\b(fade|go|goes|going|run|runs|flow|flows|segue|straight|transition)\b[^.]*\binto\b[^.]*\bnext\b/i;
const STOP = /\bstop\b/i;

const two = (n: number) => String(n).padStart(2, '0');
const normKey = (k: string) => k.replace(/\s+/g, '').replace('♭', 'b').replace('♯', '#').replace(/(min|minor)$/i, 'm');
const unslug = (s: string) => {
  let t = s;
  try {
    t = decodeURIComponent(s);
  } catch {
    // keep it as it is
  }
  return t.replace(/-/g, ' ').replace(/\s+/g, ' ').trim();
};

/** A MultiTracks link (the email sometimes has it twice, as Markdown "[url](url)": the one in brackets wins). */
export function parseLink(line: string): EmailSong['link'] {
  // Links have brackets in them ("Angels-(Glory-To-God)"), so take whole words, not up to a ")".
  const md = line.lastIndexOf('](');
  const candidate = md >= 0 ? line.slice(md + 2).trim().replace(/\)$/, '') : line.trim().split(/\s+/).find((w) => /multitracks\.com\/songs\//i.test(w));
  const url = candidate && /^https?:\/\/(?:www\.)?multitracks\.com\/songs\//i.test(candidate) ? candidate : undefined;
  if (!url) return null;
  const m = /\/songs\/([^/]+)\/([^/]+)\/([^/]+)/.exec(url);
  if (!m) return null;
  return { artist: unslug(m[1]), album: unslug(m[2]), song: unslug(m[3]), url };
}

/** What to do after a song, from Cameron's note. */
export function afterFromNote(note: string): { after: 'stop' | 'flow'; flag: string | null } {
  const n = note.trim();
  if (!n) return { after: 'stop', flag: null };
  if (FLOW.test(n)) return { after: 'flow', flag: null };
  if (/^stop at the end( of the song)?\.?$/i.test(n) || (STOP.test(n) && n.split(/\s+/).length <= 7)) return { after: 'stop', flag: null };
  return { after: 'stop', flag: n };
}

/**
 * The year a month/day falls in: the first such date from two months ago on (an email in late November
 * is about this December; the same email read in January still is).
 */
function yearFor(month: number, day: number, today: Date): number {
  const y = today.getFullYear();
  for (const year of [y - 1, y, y + 1]) {
    if ((today.getTime() - new Date(year, month, day).getTime()) / 86400_000 <= 60) return year;
  }
  return y + 1;
}

export function parseEmail(text: string, today = new Date()): EmailService[] {
  const services: EmailService[] = [];
  let cur: EmailService | null = null;
  let lastSong: EmailSong | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const h = HEADING.exec(line);
    const month = h ? MONTHS.indexOf(h[2].toLowerCase()) : -1;
    if (h && month >= 0) {
      const day = Number(h[3]);
      const year = h[4] ? Number(h[4]) : yearFor(month, day, today);
      const weekday = h[1][0].toUpperCase() + h[1].slice(1).toLowerCase();
      const label = h[5]?.trim() || weekday;
      cur = {
        heading: line,
        name: `${label} ${two(month + 1)} ${two(day)} ${two(year % 100)}`,
        date: `${year}-${two(month + 1)}-${two(day)}`,
        songs: [],
      };
      services.push(cur);
      lastSong = null;
      continue;
    }
    if (!cur) continue;
    const s = SONG.exec(line);
    if (s) {
      const note = (s[4] ?? '').trim();
      lastSong = { title: s[2].trim(), key: normKey(s[3]), note, ...afterFromNote(note), link: null };
      cur.songs.push(lastSong);
      continue;
    }
    if (lastSong && !lastSong.link && /multitracks\.com\/songs\//i.test(line)) lastSong.link = parseLink(line);
  }
  // The last song of a service always stops.
  for (const sv of services) {
    const last = sv.songs[sv.songs.length - 1];
    if (last && last.after === 'flow') last.after = 'stop';
  }
  return services.filter((sv) => sv.songs.length);
}

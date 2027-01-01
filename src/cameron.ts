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
// Or, as on December 27 2026: no weekday, a song count, and no numbers:
//
//   December 27th 5 songs
//   The King Is In The Room (A)
//   https://www.multitracks.com/songs/...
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
  warnings: string[]; // anything suggesting a song was missed: the heading's count, a link with no song
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const HEADING = /^(monday|tuesday|wednesday|thursday|friday|saturday|sunday),?\s+([a-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?\s*(?:[:\-–—]\s*(.+?))?\s*$/i;
// A heading without a weekday, with or without "5 songs" (but not a sentence that starts with a date).
// "Sunday, 13 December", "Sunday 12/13".
const DAY_FIRST = /^((?:mon|tues|wednes|thurs|fri|satur|sun)day),?\s+(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]+)\.?(.*)$/i;
const SLASHED = /^((?:mon|tues|wednes|thurs|fri|satur|sun)day),?\s+(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?(?!\d)(.*)$/i;
const DATE_HEADING = /^([a-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?\s*(?:[:\-–—]\s*(.+?))?\s*$/i;
const COUNT = /[\s,:;\-–—(]+(\d{1,2})\s+songs?\)?\s*[:.]?\s*$/i;
// A song without a number: only in a service whose songs aren't numbered. The key must be a capital.
const PLAIN_SONG = /^(.+?)\s+\(\s*([A-G][b#♭♯]?\s*(?:m|min|minor)?)\s*\)\s*(?:[,.;:\-–—]\s*(.*?))?\s*$/;
const SONG = /^\s*(\d+)[.)]\s*(.+)\s+\(\s*([A-G][b#♭♯]?\s*(?:m|min|minor)?)\s*\)\s*(?:[,.;:\-–—]?\s*(.*?))?\s*$/i;
// ("go straight into the next chorus" is about the song itself.)
const FLOW = /\b(fade|go|goes|going|run|runs|flow|flows|segue|straight|transition)\b[^.]*\binto\b[^.]*\bnext\b(?!\s+(?:verse|(?:pre[- ]?)?chorus|bridge|vamp|refrain|tag|instrumental|interlude|turnaround|breakdown|outro|section|part)\b)/i;
const AS_IS = /^(?:(?:play\s+)?(?:the\s+)?song\s+)?as[- ]is[.!]*$/i; // "Song as is.": nothing to do
const STOP = /\bstop\b/i;
const NEGATIVE = /\b(?:don['’]?t|do not|not|no|never|without)\b/i; // "don't fade into next song": for Jeremy to read
/** "no stop", "no gap", "don't stop": these ask for the songs to run together, so they don't make a note a "not". */
const NO_STOP = /\b(?:no|not|don['’]?t|do not|without)(?:\s+an?)?\s+(?:stop|gap|break|pause)\w*/gi;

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

const monthOf = (word: string | null | undefined): number => {
  const w = (word ?? '').toLowerCase();
  return w === 'sept' ? 8 : w.length === 3 ? MONTHS.findIndex((m) => m.startsWith(w)) : MONTHS.indexOf(w);
};

/** A heading as the patterns know it: without *bold* marks, a full stop at the end, "(Communion)" or "@ 10am", month first. */
function tidyHeading(line: string): string {
  let t = line.replace(/^[*_#\s]+|[*_\s.,:–—-]+$/g, '');
  if (!/^(?:mon|tues|wednes|thurs|fri|satur|sun)day\b/i.test(t)) return t;
  t = t.replace(/\s*(?:\([^)]*\)|@.*|\bat\s+\d.*)$/i, '');
  const slashed = SLASHED.exec(t);
  if (slashed && MONTHS[Number(slashed[2]) - 1]) return `${slashed[1]}, ${MONTHS[Number(slashed[2]) - 1]} ${slashed[3]}${slashed[4] ? `, ${slashed[4].padStart(4, '20')}` : ''}${slashed[5]}`;
  const first = DAY_FIRST.exec(t);
  if (first && monthOf(first[3]) >= 0) return `${first[1]}, ${first[3]} ${first[2]}${first[4]}`;
  return t;
}

/** Looks like a service's heading (a weekday or month, and a number), though it can't be read as one. */
const maybeHeading = (line: string) => {
  const [word] = line.replace(/^[*_#\s]+/, '').split(/[^A-Za-z]/);
  return line.length <= 60 && /\d/.test(line) && (WEEKDAYS.some((d) => d.toLowerCase() === word.toLowerCase()) || (word !== 'may' && monthOf(word) >= 0));
};

/** What to do after a song, from Cameron's note. */
export function afterFromNote(note: string): { after: 'stop' | 'flow'; flag: string | null } {
  // Sentence by sentence: "Cut the last chorus. Fade into next song." is a flow, and a cut to do by hand.
  const said = note.trim().split(/(?<=[.!?])\s+/).filter((s) => s && !AS_IS.test(s)).map((s) => ({ s, ...afterSentence(s) }));
  const after = said.some((x) => x.after === 'flow') ? 'flow' : 'stop';
  // "Don't stop." next to "Fade into next song." is the same wish, not something to do by hand.
  const flag = said.filter((x) => x.flag && !(after === 'flow' && !x.s.replace(NO_STOP, '').replace(/[^a-z]/gi, ''))).map((x) => x.flag).join(' ');
  return { after, flag: flag || null };
}

function afterSentence(n: string): { after: 'stop' | 'flow'; flag: string | null } {
  const said = n.replace(NO_STOP, ' ');
  if (NEGATIVE.test(said)) return { after: 'stop', flag: n };
  if (FLOW.test(said)) return { after: 'flow', flag: null };
  if (said !== n) return { after: 'stop', flag: n }; // "don't stop", and not what then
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

interface Reading extends EmailService {
  count: number | null; // "5 songs" in the heading
  numbered: boolean; // its songs have numbers
}

export function parseEmail(text: string, today = new Date()): EmailService[] {
  const services: EmailService[] = [];
  let cur: Reading | null = null;
  let lastSong: EmailSong | null = null;
  const all: Reading[] = [];
  let lastNumber = 0;
  const early: string[] = []; // headings that couldn't be read before the first one that could
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const c = COUNT.exec(line);
    const bare = tidyHeading(c ? line.slice(0, c.index) : line);
    const w = HEADING.exec(bare);
    const h = w ? w.slice(1) : [null, ...(DATE_HEADING.exec(bare)?.slice(1) ?? [])];
    const month = monthOf(h[1]);
    if (month >= 0) {
      const day = Number(h[2]);
      const year = h[3] ? Number(h[3]) : yearFor(month, day, today);
      const weekday = h[0] ? h[0][0].toUpperCase() + h[0].slice(1).toLowerCase() : WEEKDAYS[new Date(year, month, day).getDay()];
      const label = (h[4]?.trim() || weekday).replace(/[/\\:]+/g, '-'); // it's a file name too ("4/5:30")
      cur = {
        heading: line,
        name: `${label} ${two(month + 1)} ${two(day)} ${two(year % 100)}`,
        date: `${year}-${two(month + 1)}-${two(day)}`,
        songs: [], warnings: early.splice(0), count: c ? Number(c[1]) : null, numbered: false,
      };
      all.push(cur);
      lastSong = null;
      lastNumber = 0;
      continue;
    }
    const isLink = /multitracks\.com\/songs\//i.test(line);
    const s = SONG.exec(line);
    if (!s && !isLink && !PLAIN_SONG.test(line) && maybeHeading(line)) {
      // Its songs would end up in the service before it (or nowhere): never without saying so.
      (cur ? cur.warnings : early).push(`Ablecon couldn't read "${line}" as a date: if it starts another service, that one is missing or its songs are in this one`);
      lastSong = null;
    }
    if (!cur) continue;
    const n = Number(/^(\d{1,2})[.)]\s*[^\s\d]/.exec(line)?.[1] ?? 0);
    if (n) {
      if (!s) {
        cur.warnings.push(`Ablecon couldn't read "${line}": it needs its key, as in "${n}. Title (G)"`);
        lastSong = null; // the link under it isn't the song before's
      } else if (lastNumber && n !== lastNumber + 1) {
        cur.warnings.push(`The song numbers go from ${lastNumber} to ${n}: a song or a service's date may be missing`);
      }
      lastNumber = n;
      if (!s) continue;
    }
    if (s && !cur.numbered) {
      cur.numbered = true; // the songs are numbered: anything without a number before them wasn't one
      cur.songs = [];
    }
    const plain = !s && !cur.numbered && !isLink ? PLAIN_SONG.exec(line) : null;
    const found = s ? s.slice(2) : plain?.slice(1);
    if (found) {
      const note = (found[2] ?? '').trim();
      lastSong = { title: found[0].trim(), key: normKey(found[1]), note, ...afterFromNote(note), link: null };
      cur.songs.push(lastSong);
      continue;
    }
    if (isLink) {
      const link = parseLink(line);
      if (lastSong && !lastSong.link) lastSong.link = link;
      else if (link && link.url !== lastSong?.link?.url) cur.warnings.push(`There's a link to "${link.song}" but no "Title (Key)" line for it: that song isn't in the list`);
    } else if (lastSong && cur.numbered && !lastSong.link) {
      // Notes on lines of their own between a numbered song and its link (Cameron's January 2027 email).
      const note = lastSong.note ? `${lastSong.note}${/[.!?]$/.test(lastSong.note) ? '' : '.'} ${line}` : line;
      Object.assign(lastSong, { note, ...afterFromNote(note) });
    } else if (lastSong && !lastSong.note && (FLOW.test(line) || STOP.test(line))) {
      // A note can be under the song's link too; anything else there may just be the email going on.
      Object.assign(lastSong, { note: line, ...afterFromNote(line) });
    }
  }
  for (const { count, numbered: _n, ...sv } of all) {
    // The last song of a service always stops.
    const last = sv.songs[sv.songs.length - 1];
    if (last && last.after === 'flow') last.after = 'stop';
    if (count !== null && count !== sv.songs.length) sv.warnings.unshift(`The email says ${count} songs, but Ablecon found ${sv.songs.length}`);
    if (sv.songs.length) services.push(sv);
  }
  return services;
}

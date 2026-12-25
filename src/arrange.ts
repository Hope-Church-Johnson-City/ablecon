// Separating two songs in the set open in Live (the Separate button; see src/alsedit.ts for the edit).
//
// Live doesn't tell a Remote Script which file is open or whether it has unsaved changes, so Ablecon
// looks for the saved set (.als) whose arrangement is exactly what Live reports: the same locators,
// the same clips in the same places, and the same Transpose on each clip (apart from Ablecon's own key
// changes, which it applies again when a song is cued). If none matches, the set has unsaved changes
// (or isn't saved anywhere Ablecon looks) and nothing is done. Otherwise Ablecon copies the set into
// the project's Backup folder, writes the separated set over it, and opens it in Live again.

import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { unjoinAls, type JoinCut } from './joinsong.ts';
import { readArrangement, separateAls, type SavedArrangement, type SeparateReport } from './alsedit.ts';
import { collectAll } from './prepsongs.ts';
import { changeAls, type Change, type RelayoutReport, type SongSpan } from './relayout.ts';
import { sectionAls, type SectionEdit, type SectionReport } from './sectionedit.ts';
import { copyStems } from './sundays.ts';
import { checkSwap, insertXml, swapXml, type SwapPlan, type SwapSource } from './swapsong.ts';
import type { Cue, TrackInfo } from './types.ts';
import { decode } from './xmltree.ts';

/** What Live reports about the open set. */
export interface OpenSet {
  cues: Cue[];
  tracks: TrackInfo[]; // with every arrangement clip
  /** The Transpose Ablecon itself puts on clips starting at `beats` (its key change), or null. */
  ableconPitch?: (beats: number) => number | null;
}

const near = (a: number, b: number) => Math.abs(a - b) < 1e-3;

/**
 * Why the saved arrangement isn't the one open in Live, or null when it is. Ablecon's own key
 * changes don't count (it applies them again); any other difference is a change not saved yet.
 */
export function differences(saved: SavedArrangement, open: OpenSet): string | null {
  const cues = [...open.cues].sort((a, b) => a.time - b.time);
  if (cues.length !== saved.locators.length) return `the saved set has ${saved.locators.length} locators, Live has ${cues.length}`;
  for (let i = 0; i < cues.length; i++) {
    const s = saved.locators[i];
    if (decode(s.name) !== cues[i].name || !near(s.time, cues[i].time)) return `locator "${cues[i].name}" isn't the same in the saved set`;
  }
  const live = open.tracks.flatMap((t) => t.clips.map((c) => ({ start: c.start, end: c.end, pitch: c.isAudio ? c.pitch : null, track: t.name })));
  if (live.length !== saved.clips.length) return `the saved set has ${saved.clips.length} clips, Live has ${live.length}`;
  const key = (c: { start: number; end: number }) => `${Math.round(c.start * 1000)}/${Math.round(c.end * 1000)}`;
  const pool = new Map<string, Array<{ pitch: number | null; track: string }>>();
  for (const c of saved.clips) pool.set(key(c), [...(pool.get(key(c)) ?? []), c]);
  for (const c of live) {
    const same = pool.get(key(c));
    if (!same?.length) return `a clip on "${c.track}" at beat ${Math.round(c.start * 100) / 100} isn't in the saved set`;
    const ours = open.ableconPitch?.(c.start) ?? null;
    const i = same.findIndex((s) => s.pitch === c.pitch || (c.pitch !== null && ours !== null && c.pitch === ours));
    if (i < 0) return `"${c.track}" at beat ${Math.round(c.start * 100) / 100} is transposed ${c.pitch} in Live but ${same[0].pitch} in the saved set`;
    same.splice(i, 1);
  }
  return null;
}

/**
 * Folders Ablecon always looks through for saved sets, whatever Spotlight knows: the MultiTracks folder
 * (Session Builder's Prep songs setting). Another Mac may not index the MultiTracks drive.
 */
let setFolders: () => Promise<string[]> = async () => [];
export function setSavedSetFolders(folders: () => Promise<string[]>): void {
  setFolders = folders;
}

/** Is this macOS (or the file's own permissions) not letting Ablecon in, rather than nothing there? */
const notAllowed = (err: unknown) => ['EPERM', 'EACCES'].includes((err as NodeJS.ErrnoException)?.code ?? '');

/** `denied` gets the folders macOS doesn't let Ablecon read. */
async function walkSets(dir: string, depth: number, into: string[], denied: string[]): Promise<void> {
  const inside = await fs.readdir(dir, { withFileTypes: true }).catch((err) => {
    if (notAllowed(err)) denied.push(dir);
    return [];
  });
  for (const e of inside) {
    const full = path.join(dir, e.name);
    if (e.isDirectory() && depth > 0 && !e.name.startsWith('.') && !['Backup', 'MultiTracks', 'Samples', 'Ableton Project Info'].includes(e.name)) await walkSets(full, depth - 1, into, denied);
    else if (e.isFile() && e.name.endsWith('.als') && !e.name.startsWith('.')) into.push(full);
  }
}

/**
 * Where Ablecon looks for saved sets: Spotlight's list of .als files, and always the usual folders and
 * the MultiTracks folder (Sessions & Temps and Songs), in case Spotlight doesn't index that drive.
 *
 * The Desktop and Documents are looked in even when Spotlight answers: Spotlight leaves out what macOS
 * doesn't let Ablecon read, without saying so. macOS forgets that permission with every new version of
 * Ablecon, and only asks for it again when Ablecon really looks in the folder.
 */
export async function savedSets(denied: string[] = []): Promise<string[]> {
  const found = await new Promise<string[]>((resolve) => {
    const p = spawn('mdfind', ['kMDItemFSName == "*.als"'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('error', () => resolve([]));
    p.on('close', () => resolve(out.split('\n').filter(Boolean)));
  });
  const files = [...found];
  for (const d of ['Desktop', 'Music', 'Documents']) await walkSets(path.join(os.homedir(), d), 3, files, denied);
  for (const root of await setFolders().catch(() => [])) await walkSets(root, 6, files, denied);
  return [...new Set(files)];
}

export interface FindOptions {
  files?: (denied: string[]) => Promise<string[]>; // candidate .als files (default: savedSets)
  maxAgeDays?: number; // only sets saved this recently (default 60)
}

/** The saved set that is the one open in Live, or why there isn't one. */
export async function findSavedSet(open: OpenSet, opts: FindOptions = {}): Promise<{ file: string } | { error: string }> {
  const denied: string[] = []; // what macOS didn't let Ablecon read
  const files = (await (opts.files ?? savedSets)(denied)).filter((f) => !f.split(path.sep).includes('Backup'));
  const since = Date.now() - (opts.maxAgeDays ?? 60) * 86400_000;
  const candidates: Array<{ file: string; mtime: number }> = [];
  for (const file of files) {
    const st = await fs.stat(file).catch(() => null);
    if (st && st.mtimeMs >= since) candidates.push({ file, mtime: st.mtimeMs });
  }
  candidates.sort((a, b) => b.mtime - a.mtime);
  let closest: string | null = null; // why the newest set with the same songs didn't match
  const names = new Set(open.cues.map((c) => c.name));
  const found: Array<{ file: string; mtime: number }> = []; // the same set can be saved in two places
  const seen = new Set<string>(); // the same file under two paths is one
  for (const { file, mtime } of candidates) {
    let saved: SavedArrangement;
    try {
      const st = await fs.stat(file);
      if (seen.has(`${st.dev}/${st.ino}`)) continue;
      seen.add(`${st.dev}/${st.ino}`);
      const xml = gunzipSync(await fs.readFile(file)).toString('utf8');
      // Once found, only a set naming every marker can be another copy (reading each in full takes time).
      if (found.length && !open.cues.every((c) => !/^[\w ()#*-]+$/.test(c.name) || xml.includes(`"${c.name}"`))) continue;
      saved = readArrangement(xml);
    } catch (err) {
      if (notAllowed(err)) denied.push(path.dirname(file));
      continue; // not a set Ablecon can read
    }
    const why = differences(saved, open);
    if (!why) {
      found.push({ file, mtime });
      continue;
    }
    if (!closest && saved.locators.some((l) => names.has(decode(l.name)) && !/^(stop|--)$/i.test(l.name))) closest = `${path.basename(file)}: ${why}`;
  }
  if (found.length) {
    // Two copies just alike (on the drive and on the Desktop, or after a Save As): only the one Live has
    // open may be changed. Saving it in Live makes it clearly the newest.
    const [first, second] = found;
    if (second && !(Date.now() - first.mtime < 10 * 60_000 && first.mtime - second.mtime > 5000)) {
      return { error: `This set is saved in ${found.length} places, all just alike (${found.map((f) => f.file).join(' and ')}), so Ablecon can't tell which one is open. Save the set in Live (⌘S) and try again.` };
    }
    return { file: first.file };
  }
  if (!closest && denied.length) {
    const names = [...new Set(denied.map((d) => `"${path.basename(d)}"`))].join(', ');
    return { error: `macOS isn't letting Ablecon look in ${names}, so it can't find this set. In System Settings → Privacy & Security → Files & Folders, turn on every folder under Ablecon, then quit Ablecon, open it and try again.` };
  }
  return {
    error: closest
      ? `The saved set isn't the same as the one open in Live (${closest}). Save the set in Live (⌘S) and try again.`
      : 'Ablecon couldn\'t find this set saved on this Mac. Save it in Live (⌘S) and try again.',
  };
}

/** "Sunday 12 06 26 [2026-11-30 181502].als", Live's own backup naming. */
export function backupName(file: string, now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())} ${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  return path.join(path.dirname(file), 'Backup', `${path.basename(file, '.als')} [${stamp}].als`);
}

/** Opens a set in Live (macOS `open`), which loads it again if it's the one open. */
export function openInLive(file: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn('open', [file], { stdio: 'ignore' });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`couldn't open ${file} in Live`))));
  });
}

export interface SeparateResult {
  file: string;
  backup: string;
  opened?: boolean; // false: written, but Live didn't open it again
  report: SeparateReport;
}

/**
 * Separates the song starting at `at` from the one before it in the saved set that is open in Live,
 * keeping a backup, then opens the set in Live again. `joined`: Ablecon joined them at the first song's
 * Ending; that Ending is put back from the set as it was then.
 */
export async function separateOpenSet(
  open: OpenSet,
  at: number,
  opts: RewriteOptions & { joined?: JoinCut & { backup: string }; sectionsTrack?: string } = {},
): Promise<SeparateResult> {
  const { joined } = opts;
  if (joined) {
    const old = await fs.readFile(joined.backup).catch(() => {
      throw new Error(`the set as it was before they were joined (${path.basename(joined.backup)}) can't be read from the Backup folder, so the first song's Ending can't be put back`);
    });
    return rewriteOpenSet(open, (als) => unjoinAls(als, at, old, joined, opts.sectionsTrack), opts);
  }
  return rewriteOpenSet(open, (als) => separateAls(als, { at }), opts);
}

export interface RewriteOptions extends FindOptions {
  open?: (file: string) => Promise<void>; // default: open it in Live
  now?: Date;
  /** Told each step as it starts, with how far along the whole job is (0..1), for Session Builder's progress bar. */
  step?: (text: string, fraction: number) => void;
  /** Is Live playing now? Asked again just before the set is written and opened: it may have started meanwhile. */
  playing?: () => boolean;
}

/**
 * Writes the changed set over `file`, which held `original`: only if nobody saved it meanwhile and Live
 * doesn't play, with the set as it was kept in its Backup folder first, and never half a set. Then opens it
 * in Live. Once it's written the change has happened, so a problem opening it is no error: `opened` says.
 */
async function replaceSet(file: string, original: Buffer, als: Buffer, opts: RewriteOptions): Promise<{ file: string; backup: string; opened: boolean }> {
  const step = opts.step ?? (() => {});
  step('Keeping the set as it was in its Backup folder', 0.88);
  const backup = await keepBackup(file, original, opts.now);
  step('Saving the set', 0.92);
  const tmp = `${file}.ablecon-tmp`;
  try {
    await fs.writeFile(tmp, als);
    if (opts.playing?.()) throw new Error('Live started playing meanwhile, so nothing was changed. Stop Live and try again.');
    if (!(await fs.readFile(file)).equals(original)) throw new Error('the set was saved in Live meanwhile, so nothing was changed. Try again.');
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    await fs.rm(backup, { force: true }).catch(() => {}); // a copy of a set that didn't change
    throw err;
  }
  let opened = false;
  if (!opts.playing?.()) {
    step('Opening it in Live', 0.96);
    opened = await (opts.open ?? openInLive)(file).then(() => true, () => false);
  }
  step('Done', 1);
  return { file, backup, opened };
}

/** The set as it was into its Backup folder, never over another backup (two changes in one second). */
async function keepBackup(file: string, original: Buffer, now = new Date()): Promise<string> {
  for (let i = 0; ; i++) {
    const backup = backupName(file, new Date(now.getTime() + i * 1000));
    await fs.mkdir(path.dirname(backup), { recursive: true });
    try {
      await fs.writeFile(backup, original, { flag: 'wx' });
      return backup;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || i > 60) throw err;
    }
  }
}

/**
 * Changes the saved set that is open in Live: finds it (exactly what Live has open), keeps a backup in
 * its Backup folder, writes the changed set in one go, and opens it in Live again. `edit` throws, in
 * words for Jeremy, when the change can't be made; then nothing is written.
 */
export async function rewriteOpenSet<R>(
  open: OpenSet,
  edit: (als: Buffer) => { als: Buffer; report: R },
  opts: RewriteOptions = {},
): Promise<{ file: string; backup: string; opened: boolean; report: R }> {
  const step = opts.step ?? (() => {});
  step('Finding the saved set', 0.05);
  const found = await findSavedSet(open, opts);
  if ('error' in found) throw new Error(found.error);
  step('Changing the set', 0.3);
  const original = await fs.readFile(found.file);
  const { als, report } = edit(original);
  return { ...await replaceSet(found.file, original, als, opts), report };
}

/** Join, Move, Remove or a gap change, in the saved set open in Live (see src/relayout.ts). */
export function changeOpenSet(
  open: OpenSet,
  songs: SongSpan[],
  change: Change,
  opts: RewriteOptions & { sectionsTrack?: string } = {},
): Promise<{ file: string; backup: string; opened: boolean; report: RelayoutReport }> {
  return rewriteOpenSet(open, (als) => changeAls(als, songs, change, { sectionsTrack: opts.sectionsTrack }), opts);
}

/**
 * A section taken out, added again or put back, in the saved set open in Live (see src/sectionedit.ts).
 * `old` is the set as it was before a section was taken out (for putting it back).
 */
export async function sectionOpenSet(
  open: OpenSet,
  edit: SectionEdit,
  songNames: string[],
  old: string | null,
  opts: RewriteOptions = {},
): Promise<{ file: string; backup: string; opened: boolean; report: SectionReport }> {
  let before: Buffer | null = null;
  if (old) {
    try {
      before = await fs.readFile(old);
    } catch {
      throw new Error(`the set as it was (${path.basename(old)}) isn't in the Backup folder any more, so the section can't be put back`);
    }
  }
  return rewriteOpenSet(open, (als) => sectionAls(als, edit, songNames, before), opts);
}

export interface SwapResult {
  file: string;
  backup: string;
  opened: boolean; // Live was asked to open it again
  plan: SwapPlan;
  copied: number;
}

/**
 * Swaps song `k` of the saved set open in Live for `source` (src/swapsong.ts): finds the saved set,
 * copies the new song's stems into its project's MultiTracks folder (never over another file), does a
 * Collect All, checks the new set, keeps the set as it was in its Backup folder, writes the new one in one
 * go and opens it in Live again. `backup` (Swap back) is the set as it was before the swap.
 */
export async function swapOpenSet(
  open: OpenSet,
  songs: SongSpan[],
  k: number,
  source: { session: string; title: string } | { backup: string; songs: SongSpan[]; index: number; title: string },
  opts: RewriteOptions = {},
): Promise<SwapResult> {
  const step = opts.step ?? (() => {});
  step('Finding the saved set', 0.03);
  const found = await findSavedSet(open, opts);
  if ('error' in found) throw new Error(found.error);
  const project = path.dirname(found.file);
  const original = await fs.readFile(found.file);
  const xml = gunzipSync(original).toString('utf8');
  const copiesFile = path.join(project, '.stem_copies.json');
  let earlier: Array<[string, string]> = [];
  try {
    earlier = JSON.parse(await fs.readFile(copiesFile, 'utf8'));
  } catch {
    // none yet
  }
  let src: SwapSource;
  if ('session' in source) src = { from: 'session', session: source.session, title: source.title };
  else {
    let old: Buffer;
    try {
      old = await fs.readFile(source.backup);
    } catch {
      throw new Error(`the set as it was (${path.basename(source.backup)}) isn't in the Backup folder any more, so the song can't be swapped back`);
    }
    src = { from: 'backup', xml: gunzipSync(old).toString('utf8'), songs: source.songs, index: source.index, title: source.title };
  }
  step('Putting the song in', 0.08);
  const plan = await swapXml(xml, songs, k, src, { project, taken: new Map(earlier) });
  // The stems first, so Live finds them when it opens the set.
  const willCopy = new Set(plan.copies.map(([, d]) => path.join(project, 'MultiTracks', d)));
  checkSwap(xml, plan, songs, k, project, willCopy);
  if (plan.copies.length) {
    const n = plan.copies.length;
    step(`Copying stems for "${plan.newSong}": 0 of ${n}`, 0.15);
    await copyStems(project, plan.copies, (done) => step(`Copying stems for "${plan.newSong}": ${done} of ${n}`, 0.15 + (0.65 * done) / n));
    await fs.writeFile(copiesFile, JSON.stringify([...earlier, ...plan.copies]));
  }
  step('Collect All', 0.82);
  const collected = await collectAll(plan.xml, project);
  if (collected.missing.length) throw new Error(`these sound files aren't on the drive: ${collected.missing.map((m) => path.basename(m)).join(', ')}: nothing was changed`);
  plan.xml = collected.xml;
  step('Checking the new set', 0.85);
  checkSwap(xml, plan, songs, k, project, new Set());
  return { ...await replaceSet(found.file, original, gzipSync(Buffer.from(plan.xml, 'utf8')), opts), plan, copied: plan.copies.length };
}

/**
 * Puts back a song taken out with Remove (src/swapsong.ts insertXml): from the set as it was (`backup`),
 * back where it was, in the saved set open in Live; checked, backed up, written, opened again.
 */
export async function putBackOpenSet(
  open: OpenSet,
  songs: SongSpan[],
  source: { backup: string; songs: SongSpan[]; index: number; title: string },
  opts: RewriteOptions = {},
): Promise<{ file: string; backup: string; opened: boolean; report: SwapPlan }> {
  let old: Buffer;
  try {
    old = await fs.readFile(source.backup);
  } catch {
    throw new Error(`the set as it was (${path.basename(source.backup)}) isn't in the Backup folder any more, so the song can't be put back`);
  }
  const before = gunzipSync(old).toString('utf8');
  const project = path.dirname(path.dirname(source.backup));
  return rewriteOpenSet(open, (als) => {
    const xml = gunzipSync(als).toString('utf8');
    const plan = insertXml(xml, songs, { xml: before, songs: source.songs, index: source.index, title: source.title });
    checkSwap(xml, plan, songs, -1, project, new Set());
    return { als: gzipSync(Buffer.from(plan.xml, 'utf8')), report: plan };
  }, opts);
}

/**
 * Undo: the saved set open in Live (`file`) back to exactly how it was, byte for byte, from the copy kept
 * in its Backup folder before a change. The set as it is now is kept there too, so nothing is lost.
 */
export async function restoreOpenSet(
  open: OpenSet,
  file: string,
  backup: string,
  opts: RewriteOptions = {},
): Promise<{ file: string; backup: string; opened: boolean; report: null }> {
  let old: Buffer;
  try {
    old = await fs.readFile(backup);
    readArrangement(gunzipSync(old).toString('utf8'));
  } catch {
    throw new Error(`the set as it was (${path.basename(backup)}) isn't in the Backup folder any more, or can't be read, so this can't be undone`);
  }
  return rewriteOpenSet(open, () => ({ als: old, report: null }), { ...opts, files: async () => [file], maxAgeDays: Infinity });
}

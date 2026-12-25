// Session Builder's Prep Songs: the MultiTracks songs on Jeremy's drive still waiting to be prepped, and
// prepping one (src/songprep.ts builds the session; this does the rest of "1. Prep a song" from his
// HOPE MULTITRACKS WORKFLOW.md): check the build, copy the click sounds into the song's Samples folder,
// and save it next to MultiTrack.als under the name Jeremy chose, never over an existing file.

import { promises as fs, existsSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { prepSession, PrepStop, wavInfo, type PrepResult } from './songprep.ts';
import { applyLevels, planLevels, type LevelPlan } from './levels.ts';
import { attr, find, iter, parseXml, serializeXml, setAttr, subElement } from './xmltree.ts';

export const DEFAULT_ROOT = '/Volumes/SanDisk Extreme/Hope Church MutiTracks';
/** The prepped song every new song is built from (Jeremy's reference). */
export const DEFAULT_REFERENCE = 'Songs/All Hail King Jesus/Bethel Music/All Hail King Jesus-Homecoming-E-74.00bpm/All Hail King Jesus-E-4:4-74.als';

export interface PrepConfig {
  root: string; // the "Hope Church MutiTracks" folder
  reference: string; // relative to root, or a full path
}

export const configFile = (setlistPath: string) => path.join(path.dirname(setlistPath), 'songprep.json');

export async function loadConfig(file: string): Promise<PrepConfig> {
  try {
    const c = JSON.parse(await fs.readFile(file, 'utf8')) as Partial<PrepConfig>;
    return { root: c.root || DEFAULT_ROOT, reference: c.reference || DEFAULT_REFERENCE };
  } catch {
    return { root: DEFAULT_ROOT, reference: DEFAULT_REFERENCE };
  }
}

export async function saveConfig(file: string, c: PrepConfig): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(c, null, 2)}\n`);
}

export const referencePath = (c: PrepConfig) => (path.isAbsolute(c.reference) ? c.reference : path.join(c.root, c.reference));

export interface WaitingSong {
  dir: string; // the MultiTracks download folder (holds MultiTrack.als)
  song: string; // its folder under Songs (the song's name there)
  folder: string; // e.g. "All Hail King Jesus-Homecoming-E-74.00bpm"
  key: string | null; // from the folder name: the key the stems are in
  bpm: number | null;
}

/** "All Hail King Jesus-Homecoming-E-74.00bpm" → key E, 74 bpm. */
export function parseFolder(folder: string): { key: string | null; bpm: number | null } {
  const m = /-([A-G][b#]?m?)-([\d.]+)bpm$/.exec(folder);
  return m ? { key: m[1], bpm: Number(m[2]) } : { key: null, bpm: null };
}

/** Every MultiTracks download under Songs: folders holding MultiTrack.als. */
async function downloads(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, depth: number) => {
    if (depth > 5) return;
    for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (!e.isDirectory() || e.name.startsWith('.') || ['MultiTracks', 'Backup', 'Samples', 'Ableton Project Info'].includes(e.name)) continue;
      const d = path.join(dir, e.name);
      if (existsSync(path.join(d, 'MultiTrack.als'))) out.push(d);
      else await walk(d, depth + 1);
    }
  };
  await walk(path.join(root, 'Songs'), 0);
  return out.sort();
}

/** The downloads with no prepped session next to MultiTrack.als yet. */
export async function waitingSongs(root: string): Promise<WaitingSong[]> {
  const songs = path.join(root, 'Songs');
  const out: WaitingSong[] = [];
  for (const dir of await downloads(root)) {
    const sets = (await fs.readdir(dir)).filter((f) => f.endsWith('.als') && !f.startsWith('.') && f !== 'MultiTrack.als');
    if (sets.length) continue;
    const folder = path.basename(dir);
    out.push({ dir, song: path.relative(songs, dir).split(path.sep)[0], folder, ...parseFolder(folder) });
  }
  return out;
}

/** `<Song>-<Key>-<meter>-<bpm>[ Take Tempo].als`, e.g. "All Hail King Jesus-E-4:4-74.als". */
export function suggestName(song: string, key: string | null, r: Pick<PrepResult, 'meter' | 'tempo' | 'tempoChanges'>): string {
  return `${song}-${key ?? '?'}-${r.meter[0]}:${r.meter[1]}-${Math.trunc(r.tempo)}${r.tempoChanges > 0 ? ' Take Tempo' : ''}.als`;
}

/** Track names Ablecon knows the band doesn't play (ON); anything else ON is worth a look. */
const KNOWN_ON = /^(guide|perc|loop|fx|eg|keys \d|keys$|organ|synth|strings|oohs|pad|toms|aux drums|claps|shaker|tamb|sus cym|harp|brass|bells|horn|cello|violin|viola|mellotron|harmonium|orchestra|sfx|ambient|swell|rhodes|wurli|accordion|banjo|mandolin|dobro|steel|lap steel|whistle|flute|choir fx)/i;

export interface PrepReport {
  file: string; // the saved session
  name: string;
  tempo: number;
  tempoChanges: number;
  meter: string; // "4:4"
  click: string; // "eighths, accent every 2 beats" …
  sections: string[];
  on: string[];
  off: string[];
  check: string[]; // things for Jeremy to look at in Ableton
  levels: LevelPlan | null; // the levels set (Main peak at -6 dB), or null when they couldn't be (see check)
  samplesCopied: number;
  collected: number; // files from outside the song's folder copied into Samples/Imported (Collect All)
  missing: string[]; // files the set uses that aren't on the drive
}

const AUDIO = /\.(wav|aif|aiff|mp3|m4a|flac|ogg|caf)$/i;

/**
 * Live's File → Collect All and Save, on the saved set: every audio file the set uses from outside the
 * song's folder (the click sounds in Click and Guide Samples, the click rack's blank freezes) is copied
 * into the song's Samples/Imported folder (with its .asd) and the set points at the copy, relative to
 * the song's folder. A copy already there with the same size is used as it is. Presets (.adg) aren't
 * samples and stay as they are, as with Live's Collect All.
 */
export async function collectAll(xml: string, songDir: string): Promise<{ xml: string; collected: number; missing: string[] }> {
  const root = parseXml(xml);
  const inside = (p: string) => p.startsWith(`${songDir}/`);
  const imported = path.join(songDir, 'Samples', 'Imported');
  const done = new Map<string, string>(); // outside file -> its copy's name
  const missing = new Set<string>();
  let collected = 0;
  for (const fr of iter(root, 'FileRef')) {
    const p = find(fr, 'Path');
    const from = p && attr(p, 'Value');
    if (!from || !AUDIO.test(from) || inside(from)) continue;
    if (!existsSync(from)) {
      // Not here (e.g. another Mac's User Library), but the set's own copy inside the project is: Live
      // finds that one (the path relative to the project), so use it and don't flag it.
      const rel = find(fr, 'RelativePath');
      const relValue = rel ? attr(rel, 'Value') : '';
      const own = relValue && !relValue.startsWith('..') && !path.isAbsolute(relValue) ? path.join(songDir, relValue) : '';
      if (own && existsSync(own)) {
        setAttr(p!, 'Value', own);
        const type = find(fr, 'RelativePathType');
        if (type) setAttr(type, 'Value', 3);
        continue;
      }
      missing.add(from);
      continue;
    }
    let name = done.get(from);
    if (!name) {
      const ext = path.extname(from);
      const base = path.basename(from, ext);
      const size = (await fs.stat(from)).size;
      name = `${base}${ext}`;
      for (let k = 2; existsSync(path.join(imported, name)) && (await fs.stat(path.join(imported, name))).size !== size; k++) name = `${base} ${k}${ext}`;
      const to = path.join(imported, name);
      if (!existsSync(to)) {
        await fs.mkdir(imported, { recursive: true });
        await fs.copyFile(from, to);
        if (existsSync(`${from}.asd`) && !existsSync(`${to}.asd`)) await fs.copyFile(`${from}.asd`, `${to}.asd`);
        collected++;
      }
      done.set(from, name);
    }
    setAttr(p!, 'Value', path.join(imported, name));
    const rel = find(fr, 'RelativePath') ?? subElement(fr, 'RelativePath');
    setAttr(rel, 'Value', `Samples/Imported/${name}`);
    const type = find(fr, 'RelativePathType');
    if (type) setAttr(type, 'Value', 3); // relative to the project (the song's folder)
  }
  return { xml: serializeXml(root), collected, missing: [...missing] };
}

/**
 * Saves a new session, whole or not at all (a full disk or an unplugged drive must not leave half a
 * session that then counts as the song's), and never over one.
 */
export async function saveNew(file: string, xml: string): Promise<void> {
  const tmp = `${file}.part`;
  try {
    await fs.writeFile(tmp, gzipSync(Buffer.from(xml, 'utf8')));
    if (existsSync(file)) throw new Error(`"${path.basename(file)}" is already there: Ablecon never saves over a session`);
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/** Ids that must be unique across a set (the prep renumbers them). */
function duplicateIds(xml: string): string[] {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const e of iter(parseXml(xml))) {
    const id = attr(e, 'Id');
    if (id === undefined || !(['AutomationTarget', 'Pointee', 'ModulationTarget'].includes(e.tag) || e.tag.endsWith('ModulationTarget'))) continue;
    if (seen.has(id)) dup.add(id);
    seen.add(id);
  }
  return [...dup];
}

/** Copies a folder's files where they aren't there yet (cp -rn); returns how many were copied. */
async function copyMissing(from: string, to: string): Promise<number> {
  let n = 0;
  for (const e of await fs.readdir(from, { withFileTypes: true }).catch(() => [])) {
    const a = path.join(from, e.name);
    const b = path.join(to, e.name);
    if (e.isDirectory()) n += await copyMissing(a, b);
    else if (e.isFile() && !existsSync(b)) {
      await fs.mkdir(to, { recursive: true });
      await fs.copyFile(a, b, fs.constants?.COPYFILE_EXCL ?? 1);
      n++;
    }
  }
  return n;
}

/**
 * Builds a song (without saving): what Ablecon would save, its suggested name, and what to check.
 * Throws PrepStop for what needs a manual look.
 */
export async function previewPrep(c: PrepConfig, dir: string, step: (text: string, fraction: number) => void = () => {}) {
  const ref = referencePath(c);
  if (!existsSync(ref)) throw new PrepStop(`The reference song session isn't there: ${ref}`);
  step('Building the song session', 0.05);
  const r = await prepSession(ref, dir);
  const folder = path.basename(dir);
  const song = path.relative(path.join(c.root, 'Songs'), dir).split(path.sep)[0];
  const { key } = parseFolder(folder);
  const check: string[] = [];
  const dups = duplicateIds(r.xml);
  if (dups.length) check.push(`duplicate ids in the set (${dups.slice(0, 5).join(', ')}): don't use it, tell Claude`);
  // The stems should all be as long as each other.
  const lengths = new Map<string, number>();
  for (const t of r.tracks) {
    const { sr, frames } = await wavInfo(path.join(dir, 'MultiTracks', t.file));
    lengths.set(t.name, frames / sr);
  }
  const longest = Math.max(...lengths.values());
  for (const [n, secs] of lengths) if (longest - secs > 0.05) check.push(`${n} is ${Math.round((longest - secs) * 10) / 10} s shorter than the other stems`);
  for (const t of r.tracks) if (t.on && !KNOWN_ON.test(t.name)) check.push(`${t.name} is ON: Ablecon doesn't know this track name (turn it off if the band plays it)`);
  if (!key) check.push(`the key isn't in the folder name "${folder}": check the name`);
  if (r.tempoChanges > 0) check.push(`the tempo changes ${r.tempoChanges} time${r.tempoChanges === 1 ? '' : 's'}: "Take Tempo" added to the name (take it off if you don't want it)`);
  // Levels, as set_levels.py did after the prep (Jeremy: part of the prep, not a step of its own).
  let levels: LevelPlan | null = null;
  try {
    step('Measuring the levels', 0.2);
    levels = await planLevels(r.xml, dir, -6, (f) => step('Measuring the levels', 0.2 + 0.75 * f));
  } catch (e) {
    check.push(`levels not set: ${(e as Error).message}. Set them by hand in Ableton`);
  }
  const click = r.click === 'quarters' ? 'quarter notes, accent on beat 1'
    : r.meter[0] === 6 ? 'eighth notes, accent every dotted quarter' : 'eighth notes, accent every 2 beats';
  return {
    result: r,
    name: suggestName(song, key, r),
    report: {
      tempo: r.tempo,
      tempoChanges: r.tempoChanges,
      meter: `${r.meter[0]}:${r.meter[1]}`,
      click: `${click}, until ${r.clickUntil === r.lengthBeats ? 'the end' : `the Ending (beat ${Math.round(r.clickUntil * 100) / 100})`}`,
      sections: r.sections,
      on: r.tracks.filter((t) => t.on).map((t) => t.name),
      off: r.tracks.filter((t) => !t.on).map((t) => t.name),
      check,
      levels,
    },
  };
}

/** Preps and saves a song as `name` next to its MultiTrack.als, with the click sounds in its Samples. */
export async function prepSong(c: PrepConfig, dir: string, name: string, step: (text: string, fraction: number) => void = () => {}): Promise<PrepReport> {
  const clean = name.trim();
  if (!clean.endsWith('.als') || clean.includes('/') || clean === '.als' || clean === 'MultiTrack.als') {
    throw new Error('The name must end in .als (e.g. "All Hail King Jesus-E-4:4-74.als")');
  }
  const out = path.join(dir, clean);
  if (existsSync(out)) throw new Error(`"${clean}" is already there: Ablecon never saves over a session`);
  const { result, report } = await previewPrep(c, dir, (text, f) => step(text, f * 0.8));
  if (report.check.some((x) => x.startsWith('duplicate ids'))) throw new Error(report.check[0]);
  step('Copying the click sounds', 0.82);
  const samplesCopied = await copyMissing(path.join(path.dirname(referencePath(c)), 'Samples'), path.join(dir, 'Samples'));
  // The session finds its stems relative to its project: the song folder must be an Ableton project.
  // MultiTracks downloads come with "Ableton Project Info"; if it's missing, Live can't find the stems.
  const projectInfo = path.join(dir, 'Ableton Project Info');
  const madeProject = !existsSync(projectInfo);
  if (madeProject) await copyMissing(path.join(path.dirname(referencePath(c)), 'Ableton Project Info'), projectInfo);
  await fs.mkdir(projectInfo, { recursive: true }); // (the reference may have none to copy)
  step('Setting the levels, Collect All and saving', 0.9);
  // Levels, then Collect All, then save.
  const leveled = report.levels ? applyLevels(result.xml, report.levels.gains) : result.xml;
  const { xml, collected, missing } = await collectAll(leveled, dir);
  await saveNew(out, xml);
  const check = missing.length ? [...report.check, `${missing.length} file${missing.length === 1 ? '' : 's'} the set uses ${missing.length === 1 ? "isn't" : "aren't"} on the drive: ${missing.map((m) => path.basename(m)).join(', ')}`] : [...report.check];
  if (madeProject) check.push('the song folder had no "Ableton Project Info" (MultiTracks downloads come with one): Ablecon added it so Live finds the stems');
  return { file: out, name: clean, samplesCopied, collected, missing, ...report, check };
}

// Session Builder's Build Sundays: from Cameron's set email to Sunday sessions on the MultiTracks drive,
// as Jeremy's build_sunday.py + copy_stems.py did (src/sundaybuild.ts builds the session):
//   1. read the email (src/cameron.ts): services, songs, keys, notes, MultiTracks links;
//   2. find each song's prepped session (src/songmatch.ts);
//   3. build "<Sessions & Temps>/<name> Project/<name>.als" from the template, never over a session,
//      with the click sounds and a Collect All, then copy the stems into <project>/MultiTracks in the
//      background (resumable: stems already there with the same size are skipped).
// The stems keep their own keys: Ablecon sets each song's key from Shepherd (Jeremy's choice).

import { promises as fs, existsSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { parseEmail, type EmailService } from './cameron.ts';
import { downloads, matchSong } from './songmatch.ts';
import { buildSunday, type BuildResult, type SetList } from './sundaybuild.ts';
import { collectAll } from './prepsongs.ts';
import { find, iter, parseXml } from './xmltree.ts';
import { gunzipSync } from 'node:zlib';

export const SESSIONS = 'Sessions & Temps';
export const TEMPLATE = 'Hope Multitracks Temp.als';

export interface PlannedSong {
  title: string;
  key: string; // Cameron's key (Ablecon sets it from Shepherd)
  sessionKey: string | null; // the key the prepped song is in
  after: 'stop' | 'flow';
  note: string;
  flag: string | null; // a note to do by hand
  session: string | null;
  sessionName: string | null;
  problem: string | null; // why it can't be built yet
}

export interface PlannedService {
  name: string;
  date: string;
  heading: string;
  songs: PlannedSong[];
  warnings: string[]; // the email may have a song Ablecon didn't read
  exists: boolean; // "<name> Project/<name>.als" is already there
  project: string;
}

/** A finished Sunday to take the group track and click sounds from: the newest one with both. */
export async function groupReference(root: string, except?: string): Promise<string | null> {
  const dir = path.join(root, SESSIONS);
  const found: Array<{ file: string; t: number }> = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (!e.isDirectory() || !e.name.endsWith(' Project') || e.name === except) continue;
    const file = path.join(dir, e.name, `${e.name.replace(/ Project$/, '')}.als`);
    if (!existsSync(file) || !existsSync(path.join(dir, e.name, 'Samples'))) continue;
    found.push({ file, t: (await fs.stat(file)).mtimeMs });
  }
  for (const { file } of found.sort((a, b) => b.t - a.t)) {
    try {
      const tracks = find(parseXml(gunzipSync(await fs.readFile(file)).toString('utf8')), 'LiveSet/Tracks');
      if (tracks?.children.some((t) => t.tag === 'GroupTrack')) return file;
    } catch {
      // not readable: try the next
    }
  }
  return null;
}

/** Reads the email and finds every song's session. */
export async function planEmail(root: string, email: string, today = new Date()): Promise<PlannedService[]> {
  const services = parseEmail(email, today);
  const all = await downloads(root);
  return services.map((sv: EmailService) => {
    const project = path.join(root, SESSIONS, `${sv.name} Project`);
    return {
      name: sv.name,
      date: sv.date,
      heading: sv.heading,
      warnings: sv.warnings,
      project,
      exists: existsSync(path.join(project, `${sv.name}.als`)),
      songs: sv.songs.map((s) => {
        const m = matchSong(s, all);
        const problem = !m.download ? `no MultiTracks download on the drive matches "${s.title}"`
          : !m.session ? `${m.download.folder} isn't prepped yet (Prep songs)`
            : !m.sure ? m.why : null;
        return {
          title: s.title, key: s.key, sessionKey: m.download?.key ?? null, after: s.after, note: s.note, flag: s.flag,
          session: m.session, sessionName: m.session ? path.basename(m.session) : null, problem,
        };
      }),
    };
  });
}

export interface BuildProgress {
  name: string;
  state: 'building' | 'copying' | 'done' | 'failed';
  copied: number;
  total: number;
  error: string | null;
  report: string[];
  file: string | null;
}

/** Copies the stems a built Sunday needs into its MultiTracks folder (resumable, like copy_stems.py). */
export async function copyStems(project: string, copies: Array<[string, string]>, onEach: (done: number) => void): Promise<void> {
  const dst = path.join(project, 'MultiTracks');
  await fs.mkdir(dst, { recursive: true });
  let done = 0;
  for (const [src, name] of copies) {
    const to = path.join(dst, name);
    const size = (await fs.stat(src)).size;
    if (!(existsSync(to) && (await fs.stat(to)).size === size)) {
      await fs.copyFile(src, `${to}.part`);
      await fs.rename(`${to}.part`, to);
      if (existsSync(`${src}.asd`) && !existsSync(`${to}.asd`)) await fs.copyFile(`${src}.asd`, `${to}.asd`);
    }
    onEach(++done);
  }
}

/**
 * Builds one service: writes its session (never over one), the click sounds, does a Collect All, then
 * copies the stems. `after` overrides what follows each song (Jeremy may change Cameron's notes).
 */
export async function buildService(
  root: string,
  service: PlannedService,
  after: Array<'stop' | 'flow'>,
  progress: (p: Partial<BuildProgress>) => void,
): Promise<BuildResult> {
  const bad = service.songs.find((s) => s.problem || !s.session);
  if (bad) throw new Error(`${bad.title}: ${bad.problem ?? 'no session'}`);
  const file = path.join(service.project, `${service.name}.als`);
  if (existsSync(file)) throw new Error(`"${service.name}" is already built: Ablecon never saves over a session`);
  const groupRef = await groupReference(root, path.basename(service.project));
  if (!groupRef) throw new Error(`no finished Sunday in ${SESSIONS} to copy the song group track from`);
  const set: SetList = {
    name: service.name,
    template: path.join(root, SESSIONS, TEMPLATE),
    group_reference: groupRef,
    songs: service.songs.map((s, i) => ({ title: s.title, key: s.key, after: after[i] ?? s.after, session: s.session! })),
  };
  if (!existsSync(set.template)) throw new Error(`the template isn't there: ${set.template}`);
  const built = await buildSunday(set, { transpose: false });
  await fs.mkdir(path.join(built.project, 'MultiTracks'), { recursive: true });
  await fs.mkdir(path.join(built.project, 'Ableton Project Info'), { recursive: true });
  for (const [from, to] of built.samples) {
    if (existsSync(to)) continue;
    await fs.mkdir(path.dirname(to), { recursive: true });
    await fs.copyFile(from, to);
    if (existsSync(`${from}.asd`)) await fs.copyFile(`${from}.asd`, `${to}.asd`);
  }
  // Collect All: anything else from outside the project (stems point into it already).
  const { xml, missing } = await collectAll(built.xml, built.project);
  if (missing.length) built.report.push(`   ! not on the drive: ${missing.map((m) => path.basename(m)).join(', ')}`);
  await fs.writeFile(built.file, gzipSync(Buffer.from(xml, 'utf8')), { flag: 'wx' });
  await fs.writeFile(path.join(built.project, '.stem_copies.json'), JSON.stringify(built.copies));
  progress({ state: 'copying', total: built.copies.length, copied: 0, report: built.report, file: built.file });
  await copyStems(built.project, built.copies, (n) => progress({ copied: n }));
  progress({ state: 'done' });
  return built;
}

/** For the tests and the page: how many sessions in a set file use each kind of file (reads only). */
export async function outsideFiles(file: string): Promise<string[]> {
  const root = parseXml(gunzipSync(await fs.readFile(file)).toString('utf8'));
  const project = path.dirname(file);
  const out = new Set<string>();
  for (const fr of iter(root, 'FileRef')) {
    const p = find(fr, 'Path');
    const v = p?.attrs.find(([k]) => k === 'Value')?.[1];
    if (v && /\.(wav|aif|aiff|mp3|m4a|flac)$/i.test(v) && !v.startsWith(`${project}/`)) out.add(v);
  }
  return [...out];
}

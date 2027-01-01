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
import { parseEmail, type EmailService } from './cameron.ts';
import { downloads, matchSong } from './songmatch.ts';
import { buildSunday, type BuildResult, type SetList } from './sundaybuild.ts';
import { collectAll, saveNew } from './prepsongs.ts';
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
  choices: SongChoice[]; // with a problem: the prepped sessions it could be (`chooseVersions`)
}

export interface SongChoice {
  folder: string; // the download's folder, which names the version
  session: string;
  sessionName: string;
  sessionKey: string | null;
}

export interface PlannedService {
  name: string;
  date: string;
  heading: string;
  songs: PlannedSong[];
  warnings: string[]; // the email may have a song Ablecon didn't read
  exists: boolean; // "<name> Project/<name>.als" is already there
  unfinished: number; // stems a build that was cut short still has to copy in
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

/** The stems a built Sunday was given (what copyStems copies), or none. */
async function stemList(project: string): Promise<Array<[string, string]>> {
  try {
    const list = JSON.parse(await fs.readFile(path.join(project, '.stem_copies.json'), 'utf8')) as unknown;
    return Array.isArray(list) ? list.filter((x): x is [string, string] => Array.isArray(x) && typeof x[0] === 'string' && typeof x[1] === 'string') : [];
  } catch {
    return [];
  }
}
/** Those not in the project yet (each is copied under another name first, so one that's there is whole). */
const notCopied = (project: string, copies: Array<[string, string]>) => copies.filter(([, name]) => !existsSync(path.join(project, 'MultiTracks', name)));

/** Reads the email and finds every song's session. */
export async function planEmail(root: string, email: string, today = new Date()): Promise<PlannedService[]> {
  const services = parseEmail(email, today);
  const all = await downloads(root);
  return Promise.all(services.map(async (sv: EmailService) => {
    const project = path.join(root, SESSIONS, `${sv.name} Project`);
    const exists = existsSync(path.join(project, `${sv.name}.als`));
    return {
      name: sv.name,
      date: sv.date,
      heading: sv.heading,
      warnings: sv.warnings,
      project,
      exists,
      unfinished: exists ? notCopied(project, await stemList(project)).length : 0,
      songs: sv.songs.map((s) => {
        const m = matchSong(s, all);
        const problem = !m.download ? `no MultiTracks download on the drive matches "${s.title}"`
          : !m.session ? `${m.download.folder} isn't prepped yet (Prep songs)`
            : !m.sure ? m.why : null;
        return {
          title: s.title, key: s.key, sessionKey: m.download?.key ?? null, after: s.after, note: s.note, flag: s.flag,
          session: m.session, sessionName: m.session ? path.basename(m.session) : null, problem,
          choices: problem ? m.choices.map((d) => ({ folder: d.folder, session: d.sessions[0], sessionName: path.basename(d.sessions[0]), sessionKey: d.key })) : [],
        };
      }),
    };
  }));
}

/** The service with the versions Jeremy chose: one session per song (null: as found), only from its `choices`. */
export function chooseVersions(service: PlannedService, picks: Array<string | null | undefined>): PlannedService {
  return {
    ...service,
    songs: service.songs.map((s, i) => {
      if (!picks[i]) return s;
      const c = s.choices.find((x) => x.session === picks[i]);
      if (!c) throw new Error(`${s.title}: that isn't one of the versions it could be. Read the email again`);
      return { ...s, session: c.session, sessionName: c.sessionName, sessionKey: c.sessionKey, problem: null };
    }),
  };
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
 * A build cut short while copying (the drive unplugged, Ablecon quit) is finished: only its stems are copied.
 */
export async function buildService(
  root: string,
  service: PlannedService,
  after: Array<'stop' | 'flow'>,
  progress: (p: Partial<BuildProgress>) => void,
): Promise<BuildResult | null> {
  const file = path.join(service.project, `${service.name}.als`);
  if (existsSync(file)) {
    const left = notCopied(service.project, await stemList(service.project));
    if (!left.length) throw new Error(`"${service.name}" is already built: Ablecon never saves over a session`);
    needStems(left);
    progress({ state: 'copying', total: left.length, copied: 0, file });
    await copyStems(service.project, left, (n) => progress({ copied: n }));
    progress({ state: 'done' });
    return null;
  }
  const bad = service.songs.find((s) => s.problem || !s.session);
  if (bad) throw new Error(`${bad.title}: ${bad.problem ?? 'no session'}`);
  // A session saved there under another name uses the stems in that folder: don't touch them.
  const other = (await fs.readdir(service.project).catch(() => [])).find((f) => f.endsWith('.als') && !f.startsWith('.'));
  if (other) throw new Error(`"${path.basename(service.project)}" already has a session in it ("${other}"). Move or rename that folder first`);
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
  needStems(built.copies);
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
  await fs.writeFile(path.join(built.project, '.stem_copies.json'), JSON.stringify(built.copies)); // first: how a build cut short is finished
  await saveNew(built.file, xml);
  progress({ state: 'copying', total: built.copies.length, copied: 0, report: built.report, file: built.file });
  await copyStems(built.project, built.copies, (n) => progress({ copied: n }));
  progress({ state: 'done' });
  return built;
}

/** Every stem must be there before anything is written or copied. */
function needStems(copies: Array<[string, string]>): void {
  const gone = copies.filter(([src]) => !existsSync(src)).map(([src]) => src);
  if (gone.length) throw new Error(`${gone.length === 1 ? 'a stem isn\'t' : `${gone.length} stems aren't`} on the drive: ${gone.slice(0, 3).join(', ')}${gone.length > 3 ? '…' : ''}`);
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

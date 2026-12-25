// What Ablecon's assistant (src/assistant.ts) can do: look things up, and ask for the changes Session
// Builder and Edit already make. Every change goes through the same code as the page's buttons (same
// checks, same backups, never over a session), is described here in plain words, and only runs after
// the person presses Yes. There is nothing here that plays, stops, or touches Oh CRAP!.

import path from 'node:path';
import type { Controller } from './controller.ts';
import type { LevelSession } from './levels.ts';
import type { WaitingSong } from './prepsongs.ts';
import type { BuildProgress, PlannedService } from './sundays.ts';
import { keyMove, newTranspose, parseKey } from './shepherd.ts';
import { keyName } from './keys.ts';

export type Input = Record<string, unknown>;

/** A change, ready to be agreed to: what it will do (written by Ablecon, not by Claude), and doing it. */
export interface Proposal {
  title: string;
  detail: string;
  run: () => Promise<string>;
}

export interface AssistantTool {
  name: string;
  description: string;
  label: string; // shown while it runs
  input_schema: { type: 'object'; properties: Record<string, unknown>; required: string[]; additionalProperties: false };
  read?: (input: Input) => Promise<unknown>;
  propose?: (input: Input) => Promise<Proposal>;
}

export interface ToolDeps {
  controller: Controller;
  /** What the person has written in this chat, newest first (a set email is read from here, word for word). */
  userTexts: () => string[];
  waitingSongs: () => Promise<WaitingSong[]>;
  previewPrep: (dir: string) => Promise<{ name: string; report: unknown }>;
  runPrep: (dir: string, name: string) => Promise<unknown>;
  preppedSongs: () => Promise<LevelSession[]>;
  planEmail: (email: string) => Promise<PlannedService[]>;
  startBuild: (services: PlannedService[], name: string, after?: Array<'stop' | 'flow'>) => void;
  builds: () => { building: string | null; builds: BuildProgress[] };
  reopenMs?: number; // how long to wait for Live to open a changed set again
}

const text = (input: Input, name: string): string => {
  const v = input[name];
  if (typeof v !== 'string' || !v.trim()) throw new Error(`${name} is missing`);
  return v.trim();
};
const whole = (input: Input, name: string): number => {
  const v = input[name];
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw new Error(`${name} must be a whole number from 0`);
  return v;
};

const REOPENS = 'Save the set in Live first (⌘S). Live opens it again afterwards, and the set as it was is kept in its Backup folder.';

export function assistantTools(d: ToolDeps): AssistantTool[] {
  const c = d.controller;
  const songId = { type: 'string', description: 'The song\'s id, from get_set' };
  const section = { type: 'integer', description: 'The section\'s index in the song, from get_set' };
  const schema = (properties: Record<string, unknown> = {}, required = Object.keys(properties)) =>
    ({ type: 'object' as const, properties, required, additionalProperties: false as const });

  const rows = () => c.snapshot().rows.filter((r) => !r.missing).sort((a, b) => a.start! - b.start!);
  const row = (input: Input) => {
    const r = rows().find((x) => x.songId === text(input, 'song'));
    if (!r) throw new Error('That song isn\'t in the open Live set. Use an id from get_set.');
    return r;
  };
  const sectionOf = (r: ReturnType<typeof row>, i: number) => {
    const s = r.sections[i];
    if (!s) throw new Error(`"${r.name}" has no section ${i}`);
    return s;
  };
  /** Nothing changes while Live plays or Oh CRAP! is in use. */
  const quiet = () => {
    const s = c.snapshot();
    if (s.position.playing) throw new Error('Live is playing. Nothing can be changed until it stops.');
    if (s.panic.phase !== 'idle') throw new Error('Oh CRAP! is in use. Nothing can be changed until it\'s done.');
  };
  const inLive = () => {
    if (!c.snapshot().connected) throw new Error('Ablecon isn\'t connected to Live. Open the set in Live first.');
    quiet();
  };
  /** Changes the saved set, then waits for Live to open it again so the next look is at the new set. */
  const reopening = (title: string, job: () => Promise<void>): Proposal => ({
    title, detail: REOPENS,
    run: async () => {
      await job();
      const again = await new Promise<boolean>((resolve) => {
        const read = () => { clearTimeout(timer); resolve(true); };
        const timer = setTimeout(() => { c.off('songs', read); resolve(false); }, d.reopenMs ?? 60_000);
        c.once('songs', read);
      });
      return again
        ? 'Done. Live has opened the changed set. Ids and sections may have changed: call get_set before another change.'
        : 'Done, but Live hasn\'t opened the changed set again yet (it may be asking something on screen). Don\'t make another change until get_set shows this one.';
    },
  });
  const change = (name: string, label: string, description: string, input_schema: AssistantTool['input_schema'], propose: (input: Input) => Promise<Proposal>): AssistantTool =>
    ({ name, label, description, input_schema, propose });

  return [
    {
      name: 'get_set', label: 'Looking at the Live set',
      description: 'The Live set that is open now: its songs in the order they play, each with its id, key, tempo, what follows it, its sections (index and name), what can be put back, and the key Shepherd\'s service plan has. Call it before proposing any change to the set, and again after one.',
      input_schema: schema(),
      read: async () => {
        const s = c.snapshot();
        return {
          connectedToLive: s.connected, playing: s.position.playing,
          songs: rows().map((r) => ({
            id: r.songId, name: r.name, key: r.originalKey, tempo: r.tempo ?? r.seenTempo ?? null, tempoSetInAblecon: r.tempo !== null,
            minutes: r.seconds === null ? null : Math.round(r.seconds / 6) / 10,
            atTheEnd: r.stopAtEnd ? 'stops' : 'runs straight into the next song', runsStraightOnFrom: r.joinedTo,
            sections: r.sections.map((x, index) => ({ index, name: x.name })),
            removedSections: r.removed.map((x) => ({ id: x.id, name: x.name })),
            swappedInFor: r.swappedFrom?.oldName ?? null, shepherdKey: r.shepherdKey,
          })),
          removedSongs: s.removedSongs, warnings: s.warnings,
          shepherdPlan: s.shepherd ? { state: s.shepherd.state, message: s.shepherd.message, plan: s.shepherd.plan } : null,
        };
      },
    },
    {
      name: 'list_prepped_songs', label: 'Looking through the prepped songs',
      description: 'The prepped song sessions on the MultiTracks drive (for swap_song). Give part of a title to search.',
      input_schema: schema({ search: { type: 'string', description: 'Part of the song\'s title; "" for all' } }),
      read: async (input) => {
        const q = String(input.search ?? '').toLowerCase().trim();
        return (await d.preppedSongs()).filter((s) => `${s.song} ${s.folder}`.toLowerCase().includes(q)).map((s) => ({ song: s.song, folder: s.folder, session: s.file }));
      },
    },
    {
      name: 'list_new_songs', label: 'Looking for new downloads',
      description: 'New MultiTracks downloads that haven\'t been prepped yet.',
      input_schema: schema(),
      read: () => d.waitingSongs(),
    },
    {
      name: 'preview_prep', label: 'Checking the song',
      description: 'What prepping one new download would make: the suggested session name, tempo, meter, sections, which stems are on and off, levels, and anything to check. Saves nothing. Takes up to a minute or so.',
      input_schema: schema({ dir: { type: 'string', description: 'The download\'s dir, from list_new_songs' } }),
      read: async (input) => { quiet(); return d.previewPrep(text(input, 'dir')); },
    },
    {
      name: 'read_set_email', label: 'Reading the email',
      description: 'Reads the worship pastor\'s set email the person pasted into this chat (word for word from their message; give nothing) and finds each song\'s prepped session. Returns each service with its songs, what follows each, and any problems. If nothing was pasted, ask for the whole email.',
      input_schema: schema(),
      read: async () => (await findEmail()).services,
    },
    {
      name: 'build_progress', label: 'Checking the build',
      description: 'How the Sunday builds started from here or Session Builder are going.',
      input_schema: schema(),
      read: async () => d.builds(),
    },
    change('change_key', 'Changing the key',
      'Change a song to another key. Moves its stems and renames its marker in the open Live set. The change is unsaved in Live until the person saves.',
      schema({ song: songId, key: { type: 'string', description: 'The key to play in, e.g. "Bb" or "F#m"' } }),
      async (input) => {
        inLive();
        await c.readTransposes();
        const r = row(input);
        const from = parseKey(r.playedKey?.split('-')[0]);
        const to = parseKey(text(input, 'key'));
        if (!to) throw new Error('That isn\'t a key');
        if (!from) throw new Error(`"${r.name}" has no key in its marker, so Ablecon can't tell how far to move it. The person can name it like "${r.name} (G)" in Live.`);
        const move = keyMove(from, to);
        if (move === null) throw new Error(`${keyName(from)} to ${keyName(to)} is major against minor: ask which key is meant.`);
        if (move === 0) throw new Error(`"${r.name}" is already in ${keyName(to)}`);
        const target = newTranspose(r.semitones ?? r.liveTranspose ?? 0, move);
        return {
          title: `Change "${r.name}" from ${keyName(from)} to ${keyName(to)}`,
          detail: `Its stems move ${move > 0 ? 'up' : 'down'} ${Math.abs(move)} semitone${Math.abs(move) === 1 ? '' : 's'} and its marker gets the new key. Save the set in Live to keep it.`,
          run: async () => {
            await c.setKey(r.songId, target);
            await c.applyKeyNow(r.songId);
            const now = c.snapshot().rows.find((x) => x.songId === r.songId);
            if (now?.key?.error) throw new Error(now.key.error);
            return `Done: "${r.name}" is in ${now?.playedKey ?? keyName(to)}. Not saved in Live yet.${now?.key?.warnings.length ? ` Check: ${now.key.warnings.join('; ')}` : ''}`;
          },
        };
      }),
    change('change_tempo', 'Changing the tempo',
      'Set the tempo Ablecon plays a song at, or null to go back to the Live set\'s own tempo.',
      schema({ song: songId, bpm: { type: ['number', 'null'] } }),
      async (input) => {
        quiet();
        const r = row(input);
        const bpm = input.bpm;
        if (bpm !== null && (typeof bpm !== 'number' || !(bpm >= 20 && bpm <= 999))) throw new Error('bpm must be from 20 to 999, or null');
        return {
          title: bpm === null ? `Play "${r.name}" at the Live set's own tempo` : `Play "${r.name}" at ${bpm} BPM`,
          detail: 'Kept in Ablecon\'s setlist; the Live set itself isn\'t changed.',
          run: async () => { await c.setTempo(r.songId, bpm); return 'Done.'; },
        };
      }),
    change('change_song', 'Changing the set',
      'Change where a song is in the open set. earlier / later: one place. remove: take it out (it can be put back). join: let it run straight on from the song before. separate: put a STOP before a song that runs on from another. gap_longer / gap_shorter: one bar more or less silence before it.',
      schema({ song: songId, what: { type: 'string', enum: ['earlier', 'later', 'remove', 'join', 'separate', 'gap_longer', 'gap_shorter'] } }),
      async (input) => {
        inLive();
        const r = row(input);
        const kinds: Record<string, [string, () => Promise<void>]> = {
          earlier: [`Move "${r.name}" one place earlier`, () => c.changeSession(r.songId, 'up')],
          later: [`Move "${r.name}" one place later`, () => c.changeSession(r.songId, 'down')],
          remove: [`Take "${r.name}" out of the set`, () => c.changeSession(r.songId, 'remove')],
          join: [`Let "${r.name}" run straight on from the song before it`, () => c.changeSession(r.songId, 'join')],
          separate: [`Put a STOP before "${r.name}"`, () => c.separate(r.songId)],
          gap_longer: [`Make the gap before "${r.name}" a bar longer`, () => c.changeSession(r.songId, 'gapMore')],
          gap_shorter: [`Make the gap before "${r.name}" a bar shorter`, () => c.changeSession(r.songId, 'gapLess')],
        };
        const what = text(input, 'what');
        if (!Object.hasOwn(kinds, what)) throw new Error(`what can't be "${what}"`);
        return reopening(...kinds[what]);
      }),
    change('put_back_song', 'Putting the song back',
      'Put back a song that was taken out of the open set, where it was.',
      schema({ removed: { type: 'string', description: 'Its id in removedSongs, from get_set' } }),
      async (input) => {
        inLive();
        const rec = c.snapshot().removedSongs.find((x) => x.id === text(input, 'removed'));
        if (!rec) throw new Error('Ablecon doesn\'t remember that song');
        return reopening(`Put "${rec.name}" back in the set`, () => c.putBackSong(rec.id));
      }),
    change('remove_section', 'Taking the section out',
      'Take a section out of a song in the open set; everything after moves up. It can be put back.',
      schema({ song: songId, section }),
      async (input) => {
        inLive();
        const r = row(input);
        const i = whole(input, 'section');
        return reopening(`Take "${sectionOf(r, i).name}" (section ${i + 1} of ${r.sections.length}) out of "${r.name}"`, () => c.changeSection(r.songId, 'remove', i));
      }),
    change('repeat_section', 'Adding the section',
      'Add another copy of a section to a song in the open set, after a section of that song.',
      schema({ song: songId, section, after: { type: 'integer', description: 'Index of the section the copy goes after' } }),
      async (input) => {
        inLive();
        const r = row(input);
        const i = whole(input, 'section');
        const after = whole(input, 'after');
        return reopening(`Add another "${sectionOf(r, i).name}" to "${r.name}", after "${sectionOf(r, after).name}" (section ${after + 1} of ${r.sections.length})`,
          () => c.changeSection(r.songId, 'repeat', i, after));
      }),
    change('put_back_section', 'Putting the section back',
      'Put back a section that was taken out of a song.',
      schema({ song: songId, removed: { type: 'string', description: 'Its id in the song\'s removedSections, from get_set' } }),
      async (input) => {
        inLive();
        const r = row(input);
        const rec = r.removed.find((x) => x.id === text(input, 'removed'));
        if (!rec) throw new Error('Ablecon doesn\'t remember that section');
        return reopening(`Put "${rec.name}" back in "${r.name}"`, () => c.putBackSection(r.songId, rec.id));
      }),
    change('swap_song', 'Swapping the song',
      'Swap a song in the open set for a prepped song from the MultiTracks drive. It can be swapped back.',
      schema({ song: songId, session: { type: 'string', description: 'The prepped song\'s session, from list_prepped_songs' } }),
      async (input) => {
        inLive();
        const r = row(input);
        const s = await c.findSession(text(input, 'session'));
        if (!s) throw new Error('That isn\'t a prepped song session. Use one from list_prepped_songs.');
        return reopening(`Swap "${r.name}" for "${s.song}" (${path.basename(s.file, '.als')})`, () => c.swapSong(r.songId, s.file));
      }),
    change('swap_back', 'Swapping the song back',
      'Swap a song back for the one that was there before it was swapped in.',
      schema({ song: songId }),
      async (input) => {
        inLive();
        const r = row(input);
        if (!r.swappedFrom) throw new Error(`"${r.name}" wasn't swapped in`);
        return reopening(`Swap "${r.name}" back for "${r.swappedFrom.oldName}"`, () => c.swapBack(r.songId));
      }),
    change('prep_song', 'Prepping the song',
      'Prep a new download into a song session, with its levels set, saved next to its MultiTrack.als. Never saves over a session. Preview it first and use the suggested name unless the person wants another.',
      schema({ dir: { type: 'string', description: 'The download\'s dir, from list_new_songs' }, name: { type: 'string', description: 'The session\'s file name, ending in .als' } }),
      async (input) => {
        quiet();
        const dir = text(input, 'dir');
        const name = text(input, 'name');
        const w = (await d.waitingSongs()).find((x) => x.dir === dir);
        if (!w) throw new Error('That song isn\'t waiting to be prepped. Use a dir from list_new_songs.');
        return {
          title: `Prep "${w.song}"`,
          detail: `Saved as "${name}" in ${path.basename(dir)}. Never over a session that's there.`,
          run: async () => JSON.stringify(await d.runPrep(dir, name)),
        };
      }),
    change('build_sunday', 'Starting the build',
      'Build one service from the email read with read_set_email into a new Live set, stems copied in. Never builds over a session. It runs in the background; build_progress says how it\'s going.',
      schema({
        service: { type: 'string', description: 'The service\'s name, from read_set_email' },
        after: { type: 'array', items: { type: 'string', enum: ['stop', 'flow'] }, description: 'What follows each song, one per song, only if the person wants it different from the email' },
      }, ['service']),
      async (input) => {
        quiet();
        const name = text(input, 'service');
        const { services } = await findEmail();
        const sv = services.find((s) => s.name === name);
        if (!sv) throw new Error('That service isn\'t in the email');
        if (sv.exists) throw new Error(`"${sv.name}" is already built. Ablecon never builds over a session.`);
        const stuck = sv.songs.filter((s) => s.problem);
        if (stuck.length) throw new Error(`It can't be built yet: ${stuck.map((s) => `${s.title}: ${s.problem}`).join('; ')}`);
        let after: Array<'stop' | 'flow'> | undefined;
        if (input.after !== undefined) {
          if (!Array.isArray(input.after) || input.after.length !== sv.songs.length || !input.after.every((x) => x === 'stop' || x === 'flow')) throw new Error(`after needs "stop" or "flow" for each of the ${sv.songs.length} songs`);
          after = input.after as Array<'stop' | 'flow'>;
        }
        return {
          title: `Build ${sv.name}`,
          detail: `${sv.songs.map((s, i) => `${i + 1}. ${s.title}${i === sv.songs.length - 1 ? '' : (after?.[i] ?? s.after) === 'flow' ? ' (runs into the next)' : ' (then stops)'}`).join('\n')}\nA new Live set in Sessions & Temps, with the stems copied in.`,
          run: async () => { d.startBuild(services, sv.name, after); return 'Started. It runs in the background, with a progress bar on screen.'; },
        };
      }),
  ];

  async function findEmail() {
    for (const email of d.userTexts()) {
      const services = await d.planEmail(email);
      if (services.length) return { email, services };
    }
    throw new Error('There\'s no set email in this chat. Ask the person to paste the whole email, with each service\'s date on a line of its own.');
  }
}

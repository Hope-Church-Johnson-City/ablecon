// What Ablecon's assistant (src/assistant.ts) can do: look things up, and ask for the changes Session
// Builder and Edit already make. Every change goes through the same code as the page's buttons (same
// checks, same backups, never over a session), is described here in plain words, and only runs after
// the person presses Yes. There is nothing here that plays, stops, or touches Oh CRAP!.

import path from 'node:path';
import type { Controller } from './controller.ts';
import type { LevelSession } from './levels.ts';
import type { WaitingSong } from './prepsongs.ts';
import { chooseVersions, type BuildProgress, type PlannedService } from './sundays.ts';
import { keyMove, newTranspose, parseKey } from './shepherd.ts';
import { keyName } from './keys.ts';
import { normalType, outputLabel, usefulTypes } from './outputs.ts';
import type { MixerTrack } from './types.ts';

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
  // ---- undo: the changes made from here, last first (kept until Ablecon quits) ----
  interface Undo {
    what: string; // the change, as its card said it
    /** Going back, or null when it's already back the way it was. */
    back: () => Promise<Proposal | null>;
  }
  const undos: Undo[] = [];
  /** Which set is open, by its tracks and songs: a fader or key is only put back in the set it was changed in. */
  const openSetIs = () => JSON.stringify([c.tracks.map((t) => [t.index, t.name, t.parents]), rows().map((r) => [r.songId, r.start])]);
  /** A change made in Live itself (not in the saved file): remembered even if it only got part of the way. */
  const undoable = (p: Proposal, back: () => Promise<Proposal | null>): Proposal => ({
    ...p,
    run: async () => {
      const set = openSetIs();
      undos.push({
        what: p.title,
        back: async () => {
          await c.refreshTracks();
          if (openSetIs() !== set) throw new Error(`"${p.title}" can't be undone from here: the songs or tracks in Live aren't the same as when it was done.`);
          return back();
        },
      });
      return p.run();
    },
  });
  const inLive = () => {
    if (!c.snapshot().connected) throw new Error('Ablecon isn\'t connected to Live. Open the set in Live first.');
    quiet();
  };
  /** Changes the saved set, then waits for Live to open it again so the next look is at the new set. */
  const reopening = (title: string, job: () => Promise<void>, undo?: { detail: string }): Proposal => ({
    title, detail: undo?.detail ?? REOPENS,
    run: async () => {
      await job();
      const was = c.lastSetChange;
      if (was && !undo) {
        undos.push({
          what: title,
          back: async () => {
            const since = await c.setSince(was);
            if (since === 'back') return null;
            return reopening(`Undo: ${title}`, () => c.restoreSet(was, title), {
              detail: `${since === 'same'
                ? 'The set goes back to exactly how it was before that.'
                : 'The set goes back to exactly how it was before that. It has been saved in Live since, so anything else changed after it goes too.'} ${REOPENS}`,
            });
          },
        });
      }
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
  // ---- the mixer: tracks by "index:name", so a track that moved or was renamed is never taken for another ----
  const trackId = (t: MixerTrack) => `${t.index}:${t.name}`;
  const called = (t: MixerTrack) => (t.parents.length ? `${t.name} (${t.parents.join(', ')})` : t.name);
  const sectionsTrack = () => c.snapshot().settings.sectionsTrack.trim().toLowerCase();
  const mixerTracks = () => c.tracks.filter((t) => t.name.trim().toLowerCase() !== sectionsTrack());
  const trackOf = (id: unknown): MixerTrack => {
    const t = mixerTracks().find((x) => trackId(x) === id);
    if (!t) throw new Error(`There's no track "${String(id)}". Call get_tracks again: the tracks may have changed.`);
    return t;
  };
  const listOf = (input: Input, name: string): unknown[] => {
    const v = input[name];
    if (!Array.isArray(v) || !v.length) throw new Error(`${name} must be a list with at least one track`);
    return v;
  };
  const once = (ids: unknown[]) => { if (new Set(ids).size !== ids.length) throw new Error('The same track is in the list twice'); };
  const nTracks = (n: number) => `${n} tracks`;
  /** Several tracks changed one by one: what was done is said even when one of them fails. */
  const eachTrack = (jobs: Array<{ name: string; run: () => Promise<void> }>) => async () => {
    const done: string[] = [];
    for (const j of jobs) {
      try {
        await j.run();
      } catch (err) {
        throw new Error(`${j.name}: ${(err as Error).message}${done.length ? ` Already changed: ${done.join(', ')}.` : ' Nothing was changed.'}`);
      }
      done.push(j.name);
    }
    return 'Done. Not saved in Live yet.';
  };
  const KEEP = 'Save the set in Live to keep it.';
  const decibels = (volume: MixerTrack['volume']): number | null => {
    const said = (volume?.text ?? '').replace(/\s*dB$/, '').replace('−', '-');
    if (/^-inf/i.test(said)) return -Infinity;
    return said && Number.isFinite(Number(said)) ? Number(said) : null;
  };
  const say = (db: number | null) => (db === null ? '?' : db === -Infinity ? '−∞ dB' : `${db < 0 ? '−' : db > 0 ? '+' : ''}${Math.abs(Math.round(db * 10) / 10).toFixed(1)} dB`);
  /** Move a fader to a level in dB. Live only takes positions: 40 dB per 1.0 down to -18 dB, and below
   * that a curve, so there it's found by reading back what Live shows (never louder than -18 on the way). */
  const setLevel = async (index: number, name: string, db: number) => {
    const read = () => decibels(index === -1 ? c.masterVolume : c.tracks.find((t) => t.index === index)?.volume);
    const before = (index === -1 ? c.masterVolume : c.tracks.find((t) => t.index === index)?.volume)?.value;
    if (db === -Infinity) return c.setVolume(index, name, 0);
    if (db >= -18) {
      await c.setVolume(index, name, 0.85 + db / 40);
    } else {
      let [low, high] = [0, 0.4];
      for (let i = 0; i < 14; i++) {
        const middle = (low + high) / 2;
        await c.setVolume(index, name, middle);
        const now = read();
        if (now === null || Math.abs(now - db) < 0.05) break;
        if (now < db) low = middle; else high = middle;
      }
    }
    const now = read();
    if (now === null || Math.abs(now - db) > 0.5) {
      if (before !== undefined) await c.setVolume(index, name, before);
      throw new Error(`Live didn't take ${say(db)}, so the fader was put back.`);
    }
  };
  const external = () => c.outputChoices?.external ?? null;
  /** The outputs a track can be sent to, by the names the Tracks panel shows, with what Live calls them. */
  const outputsFor = (t: MixerTrack | null): Map<string, { type: string; channel: string | null }> => {
    const ext = external();
    const types = t ? usefulTypes(t, c.outputChoices?.types[t.index], ext) : ext ? [ext] : [];
    const normal = t && normalType(t, types);
    const out = new Map<string, { type: string; channel: string | null }>();
    if (normal) out.set('normal', { type: normal, channel: null });
    for (const type of types) {
      if (type === ext) for (const channel of c.outputChoices?.channels ?? []) out.set(`out ${channel}`.toLowerCase(), { type, channel });
      else out.set(type.toLowerCase(), { type, channel: null });
    }
    return out;
  };
  const tracksList = { type: 'array', items: { type: 'string' }, description: 'The tracks\' ids, from get_tracks' };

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
          removedSongs: s.removedSongs, warnings: s.warnings, canUndo: undos.map((u) => u.what).reverse(),
          shepherdPlan: s.shepherd ? { state: s.shepherd.state, message: s.shepherd.message, plan: s.shepherd.plan } : null,
        };
      },
    },
    {
      name: 'get_tracks', label: 'Looking at the tracks',
      description: 'The open Live set\'s tracks: each with its id, the song group it\'s in, whether it\'s muted or soloed, its fader level and its output, plus the master and the outputs there are. Call it before proposing a mute, solo, level or output change, and again after one. A group is a track too: changing it changes everything in it.',
      input_schema: schema({ search: { type: 'string', description: 'Part of a track\'s or song group\'s name; "" for all' } }),
      read: async (input) => {
        if (!c.snapshot().connected) throw new Error('Ablecon isn\'t connected to Live. Open the set in Live first.');
        await c.refreshTracks();
        const q = String(input.search ?? '').toLowerCase().trim();
        return {
          master: { id: 'master', level: say(decibels(c.masterVolume)), output: outputLabel(c.masterOutput, external()) },
          interfaceOutputs: (c.outputChoices?.channels ?? []).map((x) => `Out ${x}`),
          tracks: mixerTracks().filter((t) => [t.name, ...t.parents].join(' ').toLowerCase().includes(q)).map((t) => ({
            id: trackId(t), name: t.name, in: t.parents[0] ?? null, ...(t.isGroup ? { group: true } : {}),
            muted: t.muted, soloed: t.soloed ?? false, ...(t.mutedViaSolo ? { silentBecauseOfASolo: true } : {}),
            level: say(decibels(t.volume)), output: outputLabel(t.output, external()),
          })),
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
      description: 'Reads the worship pastor\'s set email the person pasted into this chat (word for word from their message; give nothing) and finds each song\'s prepped session. Returns each service with its songs, what follows each, notes to do by hand, and any problems. A song with choices could be more than one version: ask the person which, then give it to build_sunday as versions. If nothing was pasted, ask for the whole email.',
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
        const was = r.semitones ?? r.liveTranspose ?? 0;
        const target = newTranspose(was, move);
        const putIn = async (semitones: number) => {
          await c.setKey(r.songId, semitones);
          await c.applyKeyNow(r.songId);
          const now = c.snapshot().rows.find((x) => x.songId === r.songId);
          if (now?.key?.error) throw new Error(now.key.error);
          return now;
        };
        return undoable({
          title: `Change "${r.name}" from ${keyName(from)} to ${keyName(to)}`,
          detail: `Its stems move ${move > 0 ? 'up' : 'down'} ${Math.abs(move)} semitone${Math.abs(move) === 1 ? '' : 's'} and its marker gets the new key. Save the set in Live to keep it.`,
          run: async () => {
            const now = await putIn(target);
            return `Done: "${r.name}" is in ${now?.playedKey ?? keyName(to)}. Not saved in Live yet.${now?.key?.warnings.length ? ` Check: ${now.key.warnings.join('; ')}` : ''}`;
          },
        }, async () => {
          await c.readTransposes();
          const now = c.snapshot().rows.find((x) => x.songId === r.songId);
          if ((now?.semitones ?? now?.liveTranspose ?? 0) === was) return null;
          return {
            title: `Undo: "${r.name}" back from ${now?.playedKey ?? keyName(to)} to ${r.playedKey ?? keyName(from)}`,
            detail: `Its stems and marker go back to how they were. ${KEEP}`,
            run: async () => { await putIn(was); return 'Undone. Not saved in Live yet.'; },
          };
        });
      }),
    change('change_tempo', 'Changing the tempo',
      'Set the tempo Ablecon plays a song at, or null to go back to the Live set\'s own tempo.',
      schema({ song: songId, bpm: { type: ['number', 'null'] } }),
      async (input) => {
        quiet();
        const r = row(input);
        const bpm = input.bpm;
        if (bpm !== null && (typeof bpm !== 'number' || !(bpm >= 20 && bpm <= 999))) throw new Error('bpm must be from 20 to 999, or null');
        const was = r.tempo;
        const at = (t: number | null) => (t === null ? 'the Live set\'s own tempo' : `${t} BPM`);
        return undoable({
          title: bpm === null ? `Play "${r.name}" at the Live set's own tempo` : `Play "${r.name}" at ${bpm} BPM`,
          detail: 'Kept in Ablecon\'s setlist; the Live set itself isn\'t changed.',
          run: async () => { await c.setTempo(r.songId, bpm); return 'Done.'; },
        }, async () => {
          const now = c.snapshot().rows.find((x) => x.songId === r.songId)?.tempo ?? null;
          return now === was ? null : {
            title: `Undo: "${r.name}" back from ${at(now)} to ${at(was)}`,
            detail: 'Kept in Ablecon\'s setlist; the Live set itself isn\'t changed.',
            run: async () => { await c.setTempo(r.songId, was); return 'Undone.'; },
          };
        });
      }),
    change('mute_tracks', 'Muting',
      'Mute or unmute tracks or whole groups in the open Live set.',
      schema({ tracks: tracksList, muted: { type: 'boolean', description: 'true to mute, false to unmute' } }),
      async (input) => {
        inLive();
        await c.refreshTracks();
        const { muted } = input;
        if (typeof muted !== 'boolean') throw new Error('muted must be true or false');
        const ids = listOf(input, 'tracks');
        once(ids);
        const tracks = ids.map(trackOf).filter((t) => t.muted !== muted);
        if (!tracks.length) throw new Error(`Already ${muted ? 'muted' : 'unmuted'}`);
        const word = muted ? 'Mute' : 'Unmute';
        return undoable({
          title: tracks.length === 1 ? `${word} ${called(tracks[0])}` : `${word} ${nTracks(tracks.length)}`,
          detail: `${tracks.length === 1 ? '' : `${tracks.map(called).join('\n')}\n`}${KEEP}`,
          run: eachTrack(tracks.map((t) => ({ name: called(t), run: () => c.setMute(t.index, t.name, muted) }))),
        }, async () => {
          const back = tracks.filter((t) => (c.tracks.find((x) => trackId(x) === trackId(t))?.muted ?? false) === muted);
          return back.length ? {
            title: `Undo: ${muted ? 'unmute' : 'mute'} ${back.length === 1 ? called(back[0]) : nTracks(back.length)}`,
            detail: `${back.length === 1 ? '' : `${back.map(called).join('\n')}\n`}${KEEP}`,
            run: eachTrack(back.map((t) => ({ name: called(t), run: () => c.setMute(t.index, t.name, !muted) }))),
          } : null;
        });
      }),
    change('solo_tracks', 'Changing solos',
      'Solo or unsolo tracks or whole groups in the open Live set. While anything is soloed, every other track is silent.',
      schema({ tracks: tracksList, soloed: { type: 'boolean', description: 'true to solo, false to unsolo' } }),
      async (input) => {
        inLive();
        await c.refreshTracks();
        const { soloed } = input;
        if (typeof soloed !== 'boolean') throw new Error('soloed must be true or false');
        const ids = listOf(input, 'tracks');
        once(ids);
        const tracks = ids.map(trackOf).filter((t) => (t.soloed ?? false) !== soloed);
        if (!tracks.length) throw new Error(`Already ${soloed ? 'soloed' : 'not soloed'}`);
        const word = soloed ? 'Solo' : 'Unsolo';
        return undoable({
          title: tracks.length === 1 ? `${word} ${called(tracks[0])}` : `${word} ${nTracks(tracks.length)}`,
          detail: `${tracks.length === 1 ? '' : `${tracks.map(called).join('\n')}\n`}${soloed ? 'Every other track is silent until the solo is cleared.' : KEEP}`,
          run: eachTrack(tracks.map((t) => ({ name: called(t), run: () => c.setSolo(t.index, t.name, soloed) }))),
        }, async () => {
          const back = tracks.filter((t) => (c.tracks.find((x) => trackId(x) === trackId(t))?.soloed ?? false) === soloed);
          return back.length ? {
            title: `Undo: ${soloed ? 'unsolo' : 'solo'} ${back.length === 1 ? called(back[0]) : nTracks(back.length)}`,
            detail: `${back.length === 1 ? '' : `${back.map(called).join('\n')}\n`}${KEEP}`,
            run: eachTrack(back.map((t) => ({ name: called(t), run: () => c.setSolo(t.index, t.name, !soloed) }))),
          } : null;
        });
      }),
    change('set_levels', 'Moving the faders',
      'Move faders in the open Live set to levels in dB. For "3 dB down", work the new level out from the one in get_tracks. If a fader is at −∞ and the person says "up a bit", ask what level.',
      schema({
        levels: {
          type: 'array', description: 'One for each fader',
          items: {
            type: 'object', additionalProperties: false, required: ['track', 'db'],
            properties: { track: { type: 'string', description: 'The track\'s id, from get_tracks, or "master"' }, db: { type: ['number', 'null'], description: 'From -60 to 6 (0 is the normal place); null for all the way down' } },
          },
        },
      }),
      async (input) => {
        inLive();
        await c.refreshTracks();
        const levels = (listOf(input, 'levels') as Array<{ track?: unknown; db?: unknown } | null>).map((l) => {
          const db = l?.db;
          if (db !== null && (typeof db !== 'number' || !(db >= -60 && db <= 6))) throw new Error('db must be from -60 to 6, or null for all the way down');
          const t = l?.track === 'master' ? null : trackOf(l?.track);
          const now = t ? t.volume : c.masterVolume;
          if (!now) throw new Error(`${t ? called(t) : 'The master'} has no fader Ablecon can move`);
          return { id: l?.track, index: t?.index ?? -1, track: t?.name ?? 'Master', name: t ? called(t) : 'the master', value: now.value, now: decibels(now), db: db ?? -Infinity };
        });
        once(levels.map((l) => l.id));
        const from = (l: (typeof levels)[number]) => `from ${say(l.now)} to ${say(l.db)}`;
        return undoable({
          title: levels.length === 1 ? `Move ${levels[0].name} ${from(levels[0])}` : `Move ${levels.length} faders`,
          detail: `${levels.length === 1 ? '' : `${levels.map((l) => `${l.name}: ${from(l)}`).join('\n')}\n`}${KEEP}`,
          run: eachTrack(levels.map((l) => ({ name: l.name, run: () => setLevel(l.index, l.track, l.db) }))),
        }, async () => {
          // Back to the very same fader position, not just the same reading.
          const back = levels.flatMap((l) => {
            const now = l.index === -1 ? c.masterVolume : c.tracks.find((t) => t.index === l.index)?.volume;
            return now && Math.abs(now.value - l.value) > 1e-6 ? [{ ...l, from: decibels(now) }] : [];
          });
          return back.length ? {
            title: `Undo: ${back.length === 1 ? `${back[0].name} back from ${say(back[0].from)} to ${say(back[0].now)}` : `${back.length} faders back`}`,
            detail: `${back.length === 1 ? '' : `${back.map((l) => `${l.name}: from ${say(l.from)} to ${say(l.now)}`).join('\n')}\n`}${KEEP}`,
            run: eachTrack(back.map((l) => ({ name: l.name, run: () => c.setVolume(l.index, l.track, l.value) }))),
          } : null;
        });
      }),
    change('set_outputs', 'Changing the outputs',
      'Change where tracks\' audio goes (Live\'s Audio To) in the open Live set.',
      schema({
        outputs: {
          type: 'array', description: 'One for each track',
          items: {
            type: 'object', additionalProperties: false, required: ['track', 'to'],
            properties: { track: { type: 'string', description: 'The track\'s id, from get_tracks, or "master"' }, to: { type: 'string', description: 'One of interfaceOutputs, such as "Out 5" or "Out 3/4"; "Main"; "Sends Only"; or "Normal" for its own group (or Main outside a group). The master only goes to interfaceOutputs.' } },
          },
        },
      }),
      async (input) => {
        inLive();
        await c.refreshTracks();
        if (!c.outputChoices) throw new Error('Changing outputs needs the newer Remote Script: choose File → Install Remote Script in Ableton Live…, then restart Live.');
        const all = (listOf(input, 'outputs') as Array<{ track?: unknown; to?: unknown } | null>).map((o) => {
          const t = o?.track === 'master' ? null : trackOf(o?.track);
          const name = t ? called(t) : 'the master';
          const can = outputsFor(t);
          const to = can.get(String(o?.to ?? '').trim().toLowerCase());
          if (!to) throw new Error(`${name} can't go to "${String(o?.to)}". ${can.size ? `It can go to: ${[...can.keys()].join(', ')}.` : 'It has no audio output to change.'}`);
          const now = t ? t.output : c.masterOutput;
          return { id: o?.track, index: t?.index ?? -1, track: t?.name ?? 'Master', name, to, was: now, from: outputLabel(now, external()), into: outputLabel(to as { type: string; channel: string }, external()) };
        });
        once(all.map((o) => o.id));
        const moves = all.filter((o) => o.from !== o.into);
        if (!moves.length) throw new Error('Already going there');
        return undoable({
          title: moves.length === 1 ? `Send ${moves[0].name} to ${moves[0].into}` : `Change ${moves.length} outputs`,
          detail: `${moves.length === 1 ? `It goes to ${moves[0].from} now. ` : `${moves.map((o) => `${o.name}: ${o.from} → ${o.into}`).join('\n')}\n`}${KEEP}`,
          run: eachTrack(moves.map((o) => ({ name: o.name, run: () => c.setOutput(o.index, o.track, o.to.type, o.to.channel) }))),
        }, async () => {
          const back = moves.flatMap((o) => {
            const now = outputLabel(o.index === -1 ? c.masterOutput : c.tracks.find((t) => t.index === o.index)?.output, external());
            return now !== o.from && o.was?.type ? [{ ...o, was: o.was, now }] : [];
          });
          return back.length ? {
            title: `Undo: ${back.length === 1 ? `${back[0].name} back from ${back[0].now} to ${back[0].from}` : `${back.length} outputs back`}`,
            detail: `${back.length === 1 ? '' : `${back.map((o) => `${o.name}: ${o.now} → ${o.from}`).join('\n')}\n`}${KEEP}`,
            run: eachTrack(back.map((o) => ({ name: o.name, run: () => c.setOutput(o.index, o.track, o.was.type!, o.was.type === external() ? o.was.channel : null) }))),
          } : null;
        });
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
    change('undo_last', 'Undoing it',
      'Undo the last change made to the open set from this chat, so it\'s how it was before: any key, tempo, mute, solo, level, output, song, section or swap change. Song, section and swap changes go back to an exact copy of the set. Call it again to undo the one before that. get_set lists what can be undone (canUndo, last first). Use this, not an opposite change, whenever the person wants something back the way it was. A prep or a Sunday build can\'t be undone: it only made new files, which the person can move to the Trash.',
      schema(),
      async () => {
        inLive();
        while (undos.length) {
          const last = undos[undos.length - 1];
          const p = await last.back();
          if (p) return { ...p, run: async () => { const said = await p.run(); undos.splice(undos.indexOf(last), 1); return said; } };
          undos.pop(); // already back the way it was
        }
        throw new Error('There\'s nothing to undo: no change made from here since Ablecon was opened is still in place. Each change of songs or sections also left the set as it was in its Backup folder.');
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
        versions: {
          type: 'array', description: 'For songs with choices in read_set_email: the version the person chose. Never choose for them.',
          items: schema({ song: { type: 'integer', description: 'The song\'s place in the service, from 1' }, session: { type: 'string', description: 'The chosen one\'s session, from its choices' } }),
        },
      }, ['service']),
      async (input) => {
        quiet();
        const name = text(input, 'service');
        const { services } = await findEmail();
        const found = services.find((s) => s.name === name);
        if (!found) throw new Error('That service isn\'t in the email');
        const picks: string[] = [];
        if (input.versions !== undefined) {
          if (!Array.isArray(input.versions)) throw new Error('versions must be a list');
          for (const v of input.versions as Input[]) {
            const n = whole(v, 'song');
            if (n < 1 || n > found.songs.length) throw new Error(`song must be from 1 to ${found.songs.length}`);
            picks[n - 1] = text(v, 'session');
          }
        }
        const sv = chooseVersions(found, picks);
        if (sv.exists) throw new Error(sv.unfinished ? `"${sv.name}" is built, but ${sv.unfinished} of its stems weren't copied. Press Finish copying in Session Builder's Build Sundays.` : `"${sv.name}" is already built. Ablecon never builds over a session.`);
        const stuck = sv.songs.filter((s) => s.problem);
        if (stuck.length) throw new Error(`It can't be built yet: ${stuck.map((s) => `${s.title}: ${s.problem}${s.choices.length ? ' (ask the person which, and give it as versions)' : ''}`).join('; ')}`);
        let after: Array<'stop' | 'flow'> | undefined;
        if (input.after !== undefined) {
          if (!Array.isArray(input.after) || input.after.length !== sv.songs.length || !input.after.every((x) => x === 'stop' || x === 'flow')) throw new Error(`after needs "stop" or "flow" for each of the ${sv.songs.length} songs`);
          after = input.after as Array<'stop' | 'flow'>;
        }
        return {
          title: `Build ${sv.name}`,
          detail: `${sv.songs.map((s, i) => `${i + 1}. ${s.title}${i === sv.songs.length - 1 ? '' : (after?.[i] ?? s.after) === 'flow' ? ' (runs into the next)' : ' (then stops)'}${picks[i] ? `: ${s.choices.find((x) => x.session === picks[i])!.folder}` : ''}`).join('\n')}\nA new Live set in Sessions & Temps, with the stems copied in.`,
          run: async () => { d.startBuild(services.map((s) => (s === found ? sv : s)), sv.name, after); return 'Started. It runs in the background, with a progress bar on screen.'; },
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

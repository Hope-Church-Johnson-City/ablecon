// What Ablecon writes to its log (sent by src/logship.ts). This only listens: it changes nothing in Live,
// calls nothing that does, and an error in here goes no further.
//
// Not logged: position reports, faders, mutes, the assistant's chat, pasted emails, keys to other services. Nor
// what has a log file of its own next to the setlist (update.log, companion.log): those are collected by
// themselves on the tracks computer, and would show up twice.

import type { Controller } from './controller.ts';
import type { LiveClient } from './liveClient.ts';
import type { Log } from './logship.ts';
import type { ShepherdStatus } from './shepherd.ts';
import type { Position, Song } from './types.ts';
import { keyLabel } from './keys.ts';
import { sectionIndexAt, songAt } from './planning.ts';

const SETTLE_MS = 500; // a jump lands a moment before a song's start: that moment isn't another song starting

const keyOf = (s: Song) => (s.key ? keyLabel(s.key, s.keyEnd) : '');
const withKey = (s: Song) => (s.key ? `${s.name} (${keyOf(s)})` : s.name);

export interface LogWatch {
  /** Shepherd's state changed (or was only checked again: then nothing is logged). */
  shepherd(s: ShepherdStatus): void;
  stop(): void;
}

export function watchForLog(log: Log, live: LiveClient, controller: Controller): LogWatch {
  /** Logging must never break what it watches. */
  const safely = <A extends unknown[]>(fn: (...args: A) => void) => (...args: A) => {
    try { fn(...args); } catch { /* not worth stopping anything for */ }
  };

  // ---- Live ----
  let told: NodeJS.Timeout | null = null;
  const onConnection = safely((up: boolean) => {
    if (told) clearTimeout(told);
    told = null;
    if (!up) return log('warn', 'live.disconnected', 'Live stopped answering (closed, or busy opening a set)', { playing: controller.position.playing });
    setOpen = ''; // opened again: its songs are logged again
    const say = safely(() => log('info', 'live.connected', `Connected to Live ${live.liveVersion ?? ''}`.trim(), { live: live.liveVersion, script: live.scriptVersion }));
    if (live.liveVersion) return say();
    told = setTimeout(say, 1500); // its version comes with the next answer
    told.unref?.();
  });

  // ---- the set, and keys ----
  let setOpen = '';
  let songs: Song[] = [];
  let file = controller.file;
  let order = '';
  /** The setlist's songs in the order they're played, leaving out those missing from the set. */
  const orderNow = () => controller.file.entries.flatMap((e) => controller.songs.find((s) => s.id === e.songId)?.name ?? []).join(', ');
  const onSongs = safely(() => {
    songs = controller.songs;
    const now = songs.map((s) => s.id).join('|');
    if (now === setOpen) return;
    setOpen = now;
    file = controller.file;
    order = orderNow();
    if (!songs.length) return log('warn', 'set.opened', 'The set open in Live has no songs Ablecon can read');
    log('info', 'set.opened', `Set in Live: ${songs.length} song${songs.length === 1 ? '' : 's'}`, { songs: songs.map(withKey).join(', '), order, notes: controller.parseWarnings.join(' · ') || null });
  });
  let panic: string = controller.panicPhase;
  const onState = safely(() => {
    if (controller.panicPhase !== panic) {
      panic = controller.panicPhase;
      log(panic === 'idle' ? 'info' : 'warn', 'panic', `Oh CRAP!: ${({ idle: 'over', fadingOut: 'fading out', stopped: 'stopped, next section ready', fadingIn: 'fading back in' } as Record<string, string>)[panic] ?? panic}`);
    }
    if (controller.file !== file && controller.songs.map((s) => s.id).join('|') === setOpen) { // else a new set: onSongs says it
      file = controller.file;
      const now = orderNow();
      if (now !== order) log('info', 'setlist.order', `Setlist order: ${now}`);
      order = now;
    }
    if (controller.songs === songs) return;
    const before = new Map(songs.map((s) => [s.id, s]));
    songs = controller.songs;
    for (const s of songs) {
      const was = before.get(s.id);
      if (was && keyOf(was) !== keyOf(s)) log('info', 'key.changed', `Key of "${s.name}": ${keyOf(was) || 'none'} → ${keyOf(s) || 'none'}`, { song: s.name, from: keyOf(was), to: keyOf(s) });
    }
  });

  // ---- playing ----
  let playing = false;
  let song: Song | null = null; // the song that was logged as started
  let next: { song: Song; since: number } | null = null; // one that has only just begun
  let startedAt = 0;
  let at = 0;
  const begin = (s: Song, tempo: number) => {
    const from = song;
    song = s;
    next = null;
    startedAt = Date.now();
    log('info', 'song.start', `Playing "${s.name}"`, { song: s.name, key: keyOf(s), tempo: Math.round(tempo * 100) / 100, section: s.sections[sectionIndexAt(s, at)]?.name, from: from?.name });
  };
  const onPosition = safely((p: Position) => {
    if (p.playing) {
      const now = songAt(controller.songs, p.beats);
      at = p.beats;
      if (!playing) {
        playing = true;
        song = null;
        next = null;
        if (now) begin(now, p.tempo);
        else log('info', 'play', 'Live is playing outside any song');
      } else if (!now || now.id === song?.id) {
        next = null;
      } else if (next?.song.id !== now.id) {
        next = { song: now, since: Date.now() };
      } else if (Date.now() - next.since >= SETTLE_MS) {
        begin(now, p.tempo);
      }
    } else if (playing) {
      playing = false;
      const s = song ?? next?.song;
      log('info', 'song.stop', s ? `Stopped in "${s.name}"` : 'Stopped', { song: s?.name, section: s?.sections[sectionIndexAt(s, at)]?.name, seconds: s ? Math.round((Date.now() - startedAt) / 1000) : null });
      song = null;
      next = null;
    }
  });

  // ---- what Ablecon says on the page: keys from Shepherd, Session Builder's changes, warnings, problems ----
  const onNotice = safely((n: { level: 'info' | 'warn' | 'error'; text: string }) => log(n.level, 'notice', n.text));

  live.on('connection', onConnection);
  controller.on('songs', onSongs);
  controller.on('state', onState);
  controller.on('position', onPosition);
  controller.on('notice', onNotice);

  let shepherdSaid = '';
  return {
    shepherd: safely((s: ShepherdStatus) => {
      if (s.state === 'checking') return;
      const said = JSON.stringify([s.state, s.message, s.plan]);
      if (said === shepherdSaid) return;
      const first = !shepherdSaid;
      shepherdSaid = said;
      if (s.state === 'off') return first ? undefined : log('info', 'shepherd', 'Not connected to Shepherd');
      if (s.state === 'ok' && s.plan) {
        const p = s.plan;
        return log('info', 'shepherd', `Shepherd plan: ${[p.serviceType, p.title].filter(Boolean).join(': ')}, ${p.matched} of ${p.songs} songs are in the set`, { starts: p.startsAt, not_in_set: p.notInSet.join(', ') || null });
      }
      log(s.state === 'error' ? 'warn' : 'info', 'shepherd', s.message ?? s.state);
    }),
    stop: () => {
      if (told) clearTimeout(told);
      live.off('connection', onConnection);
      controller.off('songs', onSongs);
      controller.off('state', onState);
      controller.off('position', onPosition);
      controller.off('notice', onNotice);
    },
  };
}

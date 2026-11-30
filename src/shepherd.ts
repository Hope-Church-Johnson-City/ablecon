// Song keys from Shepherd, the church's planning system (Services → service plans).
//
// Ablecon reads the service plans around today with its connected-app key (scope services:read; see
// Shepherd's Settings → Connected apps and its developer guide, /docs/integration-api.md), picks the
// plan whose songs best match the songs in the open Live set, and gives each of those songs the key
// Shepherd has for that service. Only while Live is stopped, and only when Shepherd's key for a song
// is new to Ablecon: a key changed by hand afterwards stays until Shepherd's key changes again.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { keyName, splitKey, type MusicalKey } from './keys.ts';
import type { ShepherdMark } from './types.ts';

export const SHEPHERD_URL = 'https://shepherd.hopejc.org';
/**
 * How often Ablecon asks Shepherd for changes: every minute, so a key changed in Shepherd reaches the
 * set quickly. Each check is one request (the list); a plan is read in full only when it changed.
 * Shepherd allows 1,200 requests a minute per key.
 */
export const POLL_MS = 60_000;
/** Plans from this many days ago (a Live set prepared on Sunday is opened on Monday)… */
export const DAYS_BACK = 3;
/** …through this many days ahead. */
export const DAYS_AHEAD = 56;

// ---- matching songs ----------------------------------------------------------------------

/** "You've Already Won (Ab)" and "You’ve already won" → "youve already won". */
export function normTitle(name: string): string {
  return splitKey(name)
    .title.toLowerCase()
    .replace(/[’'`]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** The same song: the same title, or one title the start of the other ("Promises" / "Promises (Live)"). */
export function sameSong(a: string, b: string): boolean {
  const x = normTitle(a);
  const y = normTitle(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= 4 && long.startsWith(`${short} `);
}

/** "Bb", "F#m", "C# minor" → a key; anything else → null. */
export function parseKey(text: string | null | undefined): MusicalKey | null {
  if (!text) return null;
  return splitKey(`x (${text.trim()})`).key;
}

/**
 * How far to move a song from the key it's in to Shepherd's key: the shortest way, -6 to +5 (a
 * tritone goes down). A minor key against a major one counts as its relative major (Em = G).
 */
export function semitonesBetween(from: MusicalKey, to: MusicalKey): number {
  const major = (k: MusicalKey) => (k.minor ? (k.pitch + 3) % 12 : k.pitch);
  const up = (((from.minor === to.minor ? to.pitch - from.pitch : major(to) - major(from)) % 12) + 12) % 12;
  return up >= 6 ? up - 12 : up;
}

// ---- plans -------------------------------------------------------------------------------

export interface ShepherdSong {
  title: string;
  key: string | null; // the key for this service, as Shepherd writes it ("Bb")
}

export interface ShepherdPlan {
  id: string;
  title: string | null;
  serviceType: string;
  startsAt: string; // ISO time
  updatedAt: string;
  songs: ShepherdSong[];
}

/** A song in the open Live set. */
export interface SetSong {
  id: string;
  name: string;
}

export interface PlanMatch {
  plan: ShepherdPlan;
  matches: Map<string, ShepherdSong>; // Ablecon song id → its song in the plan
  notInSet: string[]; // plan songs the Live set doesn't have
}

/**
 * The plan for the open Live set: the one sharing the most songs with it (at least two, or the
 * set's only song); on a tie, the one nearest `now`, an upcoming one before a past one.
 */
export function pickPlan(plans: ShepherdPlan[], songs: SetSong[], now = new Date()): PlanMatch | null {
  const need = Math.min(2, songs.length);
  if (need === 0) return null;
  let best: PlanMatch | null = null;
  const distance = (p: ShepherdPlan) => {
    const d = Date.parse(p.startsAt) - now.getTime();
    return d >= -12 * 3600_000 ? Math.abs(d) : Math.abs(d) * 4 + 1; // the past counts four times as far
  };
  for (const plan of plans) {
    const matches = new Map<string, ShepherdSong>();
    for (const s of songs) {
      const found = plan.songs.find((p) => sameSong(p.title, s.name));
      if (found) matches.set(s.id, found);
    }
    if (matches.size < need) continue;
    const better = !best || matches.size > best.matches.size || (matches.size === best.matches.size && distance(plan) < distance(best.plan));
    if (better) {
      const used = new Set(matches.values());
      best = { plan, matches, notInSet: plan.songs.filter((s) => !used.has(s)).map((s) => s.title) };
    }
  }
  return best;
}

// ---- deciding each song's key --------------------------------------------------------------

export type { ShepherdMark };

export interface SongKeyState {
  id: string;
  // The key the stems were recorded in (heard, else the locator's): Ablecon's key change sets the clips'
  // Transpose counting from it.
  original: MusicalKey | null;
  semitones: number | null; // what's set now
  mark: ShepherdMark | null;
  liveTranspose?: number; // the clips' Transpose in Live when Ablecon has no key change for the song
}

export type KeyDecision =
  | { id: string; do: 'set'; semitones: number | null; mark: ShepherdMark }
  | { id: string; do: 'keep'; why: 'same' | 'by-hand' | 'no-key' | 'unknown-key' };

/**
 * For one song: set the key when Shepherd's key is new to Ablecon, or when Ablecon's own last
 * change was worked out from a key the song turned out not to be in (the stems were heard since).
 * A change made by hand after Ablecon's stays.
 */
export function decideKey(song: SongKeyState, shepherdKey: string | null): KeyDecision {
  const target = parseKey(shepherdKey);
  if (!target) return { id: song.id, do: 'keep', why: 'no-key' };
  if (!song.original) return { id: song.id, do: 'keep', why: 'unknown-key' };
  const key = keyName(target);
  const from = keyName(song.original);
  const prev = song.mark;
  if (prev && prev.key === key) {
    if ((song.semitones ?? 0) !== prev.semitones) return { id: song.id, do: 'keep', why: 'by-hand' };
    if (prev.from === from) return { id: song.id, do: 'keep', why: 'same' };
  }
  const semitones = semitonesBetween(song.original, target);
  // Nothing to move and nothing moved (in Ablecon or in Live): leave the song alone (null), but
  // remember Shepherd's key. Clips transposed in Live by hand are set back to the recorded key (0).
  const value = semitones === 0 && (song.semitones ?? 0) === 0 && !song.liveTranspose ? song.semitones : semitones;
  return { id: song.id, do: 'set', semitones: value, mark: { key, from, semitones } };
}

// ---- talking to Shepherd -------------------------------------------------------------------

export class ShepherdError extends Error {
  readonly status: number | null;
  constructor(message: string, status: number | null = null) {
    super(message);
    this.status = status;
  }
}

interface ApiItem {
  kind?: string;
  title?: string | null;
  key?: string | null;
  song?: { title?: string | null; key?: string | null } | null;
}

interface ApiPlan {
  id: string;
  title?: string | null;
  service_type?: { name?: string } | null;
  starts_at?: string;
  updated_at?: string;
  items?: ApiItem[];
}

const day = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: 'America/New_York' }); // YYYY-MM-DD, church time

export class ShepherdClient {
  readonly apiKey: string;
  readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;

  constructor(apiKey: string, baseUrl = SHEPHERD_URL, fetchFn: typeof fetch = fetch) {
    this.apiKey = apiKey;
    this.baseUrl = baseUrl;
    this.fetchFn = fetchFn;
  }

  async get<T>(pathAndQuery: string): Promise<T> {
    let res: Response;
    try {
      res = await this.fetchFn(`${this.baseUrl.replace(/\/+$/, '')}/api/v1${pathAndQuery}`, {
        headers: { Authorization: `Bearer ${this.apiKey}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new ShepherdError(`Can't reach Shepherd (${(err as Error).message})`);
    }
    if (res.status === 401) throw new ShepherdError('Shepherd doesn\'t accept this key (wrong, replaced or turned off)', 401);
    if (res.status === 403) throw new ShepherdError('This key can\'t read service plans: ask for "services:read" on its connection in Shepherd', 403);
    if (!res.ok) throw new ShepherdError(`Shepherd answered ${res.status}`, res.status);
    return (await res.json()) as T;
  }

  /** The key's connection, to check it works: its name and scopes. */
  ping(): Promise<{ ok: boolean; app?: string; scopes?: string[] }> {
    return this.get('/ping');
  }

  /** Plans from DAYS_BACK ago to DAYS_AHEAD ahead: id, title, service type, start, last change. */
  async plans(now = new Date()): Promise<Omit<ShepherdPlan, 'songs'>[]> {
    const from = day(new Date(now.getTime() - DAYS_BACK * 86400_000));
    const to = day(new Date(now.getTime() + DAYS_AHEAD * 86400_000));
    const data = await this.get<{ plans?: ApiPlan[] }>(`/services/plans?from=${from}&to=${to}`);
    return (data.plans ?? []).map((p) => ({
      id: p.id,
      title: p.title ?? null,
      serviceType: p.service_type?.name ?? '',
      startsAt: p.starts_at ?? '',
      updatedAt: p.updated_at ?? '',
    }));
  }

  /** One plan with its songs, each with the key for that service. */
  async plan(id: string): Promise<ShepherdPlan> {
    const p = await this.get<ApiPlan>(`/services/plans/${encodeURIComponent(id)}`);
    const songs = (p.items ?? [])
      .filter((i) => i.kind === 'song')
      .map((i) => ({ title: i.song?.title ?? i.title ?? '', key: i.song?.key ?? i.key ?? null }))
      .filter((s) => s.title);
    return { id: p.id, title: p.title ?? null, serviceType: p.service_type?.name ?? '', startsAt: p.starts_at ?? '', updatedAt: p.updated_at ?? '', songs };
  }
}

// ---- the saved key -----------------------------------------------------------------------

/** Where the connected-app key is kept on this Mac (next to the setlist, never in the setlist). */
export const keyFile = (setlistPath: string) => path.join(path.dirname(setlistPath), 'shepherd.json');

export async function loadKey(file: string): Promise<string | null> {
  try {
    const data = JSON.parse(await readFile(file, 'utf8')) as { apiKey?: unknown };
    return typeof data.apiKey === 'string' && data.apiKey.trim() ? data.apiKey.trim() : null;
  } catch {
    return null;
  }
}

export async function saveKey(file: string, apiKey: string | null): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(apiKey ? { apiKey } : {}, null, 2)}\n`, { mode: 0o600 });
}

/** What the page may see of a key: its first letters only ("shp_ab12…"). */
export const keyHint = (apiKey: string | null) => (apiKey ? `${apiKey.slice(0, 8)}…` : null);

// ---- keeping up with Shepherd --------------------------------------------------------------

export interface ShepherdStatus {
  configured: boolean; // a key is saved
  keyHint: string | null; // its first letters
  state: 'off' | 'checking' | 'ok' | 'no-plan' | 'error';
  message: string | null;
  plan: { title: string | null; serviceType: string; startsAt: string; matched: number; songs: number; notInSet: string[] } | null;
  checkedAt: string | null;
}

export interface SyncOptions {
  keyFile: string;
  envKey?: string | null; // ABLECON_SHEPHERD_KEY: used instead of the saved key (testing)
  baseUrl?: string;
  fetchFn?: typeof fetch;
  pollMs?: number;
  songs: () => SetSong[]; // the songs in the open Live set
  onMatch: (match: PlanMatch | null) => unknown; // the plan for the open set (null: none)
  onStatus: () => void; // the status changed
  now?: () => Date;
}

export class ShepherdSync {
  private readonly opts: SyncOptions;
  private apiKey: string | null = null;
  private plans: ShepherdPlan[] = [];
  private details = new Map<string, ShepherdPlan>(); // by id, while its updatedAt is the same
  private timer: NodeJS.Timeout | null = null;
  private busy: Promise<void> | null = null;
  match: PlanMatch | null = null;
  status: ShepherdStatus = { configured: false, keyHint: null, state: 'off', message: null, plan: null, checkedAt: null };

  constructor(opts: SyncOptions) {
    this.opts = opts;
  }

  private client() {
    return new ShepherdClient(this.apiKey!, this.opts.baseUrl ?? SHEPHERD_URL, this.opts.fetchFn ?? fetch);
  }

  private setStatus(patch: Partial<ShepherdStatus>) {
    this.status = { ...this.status, configured: !!this.apiKey, keyHint: keyHint(this.apiKey), ...patch };
    this.opts.onStatus();
  }

  async start(): Promise<void> {
    this.apiKey = this.opts.envKey?.trim() || (await loadKey(this.opts.keyFile));
    this.setStatus({ state: this.apiKey ? 'checking' : 'off' });
    this.timer = setInterval(() => void this.refresh().catch(() => {}), this.opts.pollMs ?? POLL_MS);
    this.timer.unref?.();
    await this.refresh().catch(() => {});
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Save a new key (checked with Shepherd first), or forget it (null). */
  async setKey(apiKey: string | null): Promise<void> {
    const key = apiKey?.trim() || null;
    if (key) {
      try {
        const pong = await new ShepherdClient(key, this.opts.baseUrl ?? SHEPHERD_URL, this.opts.fetchFn ?? fetch).ping();
        if (!pong.scopes?.includes('services:read')) {
          throw new ShepherdError('This key can\'t read service plans: ask for "services:read" on its connection in Shepherd', 403);
        }
      } catch (err) {
        this.opts.onStatus(); // the page shows the saved key's state again
        throw err;
      }
    }
    await saveKey(this.opts.keyFile, key);
    this.apiKey = key;
    this.plans = [];
    this.details.clear();
    this.match = null;
    if (!key) {
      this.setStatus({ state: 'off', message: null, plan: null, checkedAt: null });
      await this.opts.onMatch(null);
      return;
    }
    this.setStatus({ state: 'checking', message: null });
    await this.refresh();
  }

  /** Read the plans around today again (only plans that changed are read in full). */
  refresh(): Promise<void> {
    this.busy ??= this.read().finally(() => (this.busy = null));
    return this.busy;
  }

  private async read(): Promise<void> {
    if (!this.apiKey) return;
    try {
      const client = this.client();
      const list = await client.plans(this.now());
      const plans: ShepherdPlan[] = [];
      for (const p of list) {
        let full = this.details.get(p.id);
        if (!full || full.updatedAt !== p.updatedAt) {
          full = await client.plan(p.id);
          this.details.set(p.id, full);
        }
        plans.push(full);
      }
      for (const id of this.details.keys()) if (!list.some((p) => p.id === id)) this.details.delete(id);
      this.plans = plans;
      this.status = { ...this.status, checkedAt: this.now().toISOString() };
      await this.rematch();
    } catch (err) {
      this.setStatus({ state: 'error', message: (err as Error).message, checkedAt: this.now().toISOString() });
      throw err;
    }
  }

  /** Pick the plan for the open Live set again (its songs changed, or the plans did). */
  async rematch(): Promise<void> {
    if (!this.apiKey) return;
    const songs = this.opts.songs();
    this.match = pickPlan(this.plans, songs, this.now());
    const m = this.match;
    this.setStatus(
      m
        ? {
            state: 'ok',
            message: null,
            plan: { title: m.plan.title, serviceType: m.plan.serviceType, startsAt: m.plan.startsAt, matched: m.matches.size, songs: m.plan.songs.length, notInSet: m.notInSet },
          }
        : {
            state: 'no-plan',
            message: songs.length ? 'No service plan in Shepherd has the songs in this Live set' : 'Waiting for the Live set\'s songs',
            plan: null,
          },
    );
    await this.opts.onMatch(m);
  }

  private now() {
    return this.opts.now?.() ?? new Date();
  }
}

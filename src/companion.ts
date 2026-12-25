// Sets up the Stream Deck module in Bitfocus Companion on this Mac, and keeps it set up
// (app/main.js runs this at launch and every minute; see "Stream Deck" in README.md).
//
// Ablecon carries the module package (companion-module/<id>-<version>.tgz, kept in the repo). When
// Companion is running on this Mac, Ablecon talks to it the way Companion's own page does (tRPC over
// its local WebSocket, /trpc; importing a module package is only allowed from the same computer) and:
//   - imports the module if this version isn't installed yet,
//   - adds an "ablecon" connection to this Ablecon if there's none,
//   - moves connections on an older version of the module to this one (so a new Ablecon brings its
//     module with it the first time it starts), and turns them back on if they were turned off,
//   - with a new connection, adds the Stream Deck button page (companion-module/ablecon-buttons
//     .companionconfig, the 15-key page from Jeremy's Mac) as a page called "Ablecon": on a blank
//     page 1 when Companion is new, otherwise as a new page at the end. A Companion that already had
//     an Ablecon connection keeps its own buttons; the File menu can add the page there on request,
//   - once, puts the Oh CRAP! (panic) button on the Ablecon button page (found by its Ablecon keys,
//     whatever the page is called) in the bottom-right key of the 15-key layout, if that key is empty
//     and there's no Oh CRAP! button anywhere yet. Ablecon remembers it did this (stateFile), so a
//     button Jeremy removes stays removed.
// A connection using a developer copy of the module (Companion's "dev" version) is left alone, and
// nothing is changed while Live is playing (switching versions restarts the module in Companion).
// Written against Companion 5.1.

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { isNewer } from './update.ts';
import { SEMVER } from './version.ts';

export const MODULE_ID = 'hopechurch-ablecon';
export const CONNECTION_LABEL = 'ablecon'; // the prefix in $(ablecon:song_name)
export const BUTTON_PAGE_NAME = 'Ablecon'; // the page's name in ablecon-buttons.companionconfig

/** Companion's data folder on a Mac (its launcher keeps http_port and bind_ip in config.json). */
export const COMPANION_DIR = path.join(os.homedir(), 'Library', 'Application Support', 'companion');

/** "…/hopechurch-ablecon-1.2.1.tgz" → "1.2.1". */
export function packageVersion(tgz: string): string | null {
  return new RegExp(`${MODULE_ID}-(\\d+\\.\\d+\\.\\d+)\\.tgz$`).exec(tgz)?.[1] ?? null;
}

/**
 * Where Companion's page is, from its launcher settings; null when Companion has never run on this
 * Mac. Companion listens on 127.0.0.1:8000 unless it was changed in its launcher window.
 */
export async function companionUrl(dir = COMPANION_DIR): Promise<string | null> {
  if (!existsSync(dir)) return null;
  let host = '127.0.0.1';
  let port = 8000;
  try {
    const cfg = JSON.parse(await readFile(path.join(dir, 'config.json'), 'utf8')) as { http_port?: unknown; bind_ip?: unknown };
    if (Number.isInteger(cfg.http_port)) port = cfg.http_port as number;
    // 0.0.0.0 listens everywhere, this Mac included; any other address is one of this Mac's own.
    if (typeof cfg.bind_ip === 'string' && cfg.bind_ip && cfg.bind_ip !== '0.0.0.0') host = cfg.bind_ip;
  } catch {
    // No settings file yet: Companion's defaults.
  }
  return `ws://${host.includes(':') ? `[${host}]` : host}:${port}/trpc`;
}

// ---- deciding what to do ---------------------------------------------------------------

export interface CompanionConnection {
  id: string;
  label: string;
  moduleVersionId: string | null;
  enabled: boolean;
}

export type Step =
  | { do: 'install'; version: string }
  | { do: 'add'; version: string }
  | { do: 'upgrade'; id: string; label: string; from: string | null; version: string }
  | { do: 'enable'; id: string; label: string }
  | { do: 'buttons'; page: number | null } // null: a new page at the end
  | { do: 'panic'; page: number; row: number; column: number; connectionId: string };

/** A page in Companion: its number (1, 2, …), name and which keys hold something (row → column → id). */
export interface CompanionPage {
  number: number;
  name: string;
  controls: Record<number, Record<number, string | null | undefined>>;
}

/** Where a new page gets the page-up, page-number and page-down keys (Companion 5.1, row/column). */
const NAV_KEYS = new Set(['0/0', '1/0', '2/0']);

const isButtonPage = (p: CompanionPage) => p.name.trim().toLowerCase() === BUTTON_PAGE_NAME.toLowerCase();

/** A page with nothing on it but Companion's own page keys. */
export function isBlankPage(page: CompanionPage): boolean {
  for (const [row, cols] of Object.entries(page.controls ?? {})) {
    for (const [col, id] of Object.entries(cols ?? {})) if (id && !NAV_KEYS.has(`${row}/${col}`)) return false;
  }
  return true;
}

/**
 * Where the button page goes: page 1 when Companion has nothing else (a fresh Companion), otherwise a
 * new page at the end, so nobody's own page is replaced.
 */
export function buttonPageTarget(pages: CompanionPage[]): number | null {
  return pages.length === 1 && isBlankPage(pages[0]) ? pages[0].number : null;
}

/**
 * What has to change so Companion has this module version and a working connection to Ablecon.
 * The button page is added with a new connection, or when asked (addButtons), unless a page called
 * "Ablecon" is already there. `pages` is null when there's no button page to add.
 */
export function planCompanion(
  installedVersions: string[],
  connections: CompanionConnection[],
  version: string,
  pages: CompanionPage[] | null = null,
  addButtons = false,
): Step[] {
  const steps: Step[] = [];
  if (!installedVersions.includes(version)) steps.push({ do: 'install', version });
  if (connections.length === 0) steps.push({ do: 'add', version });
  for (const c of connections) {
    if (c.moduleVersionId === 'dev') continue; // someone is working on the module: hands off
    const v = c.moduleVersionId;
    // Older (or missing) versions move to this one; a newer one, from a newer Ablecon, stays.
    if (v === null || !SEMVER.test(v) || isNewer(version, v)) steps.push({ do: 'upgrade', id: c.id, label: c.label, from: v, version });
    if (!c.enabled) steps.push({ do: 'enable', id: c.id, label: c.label });
  }
  if (pages && (connections.length === 0 || addButtons) && !pages.some(isButtonPage)) steps.push({ do: 'buttons', page: buttonPageTarget(pages) });
  return steps;
}

export function describeStep(s: Step): string {
  switch (s.do) {
    case 'install': return `imported the Ablecon module ${s.version}`;
    case 'add': return `added the "${CONNECTION_LABEL}" connection (module ${s.version})`;
    case 'upgrade': return `moved "${s.label}" to module ${s.version}${s.from ? ` (was ${s.from})` : ''}`;
    case 'enable': return `turned "${s.label}" back on`;
    case 'buttons': return `added the Stream Deck buttons as page ${s.page ?? 'at the end'} ("${BUTTON_PAGE_NAME}")`;
    case 'panic': return `added the Oh CRAP! button to page ${s.page} (row ${s.row + 1}, key ${s.column + 1})`;
  }
}

// ---- the Oh CRAP! button ------------------------------------------------------------------

export const PANIC_PRESET = 'panic'; // the preset's id in companion-module/src/definitions.js
/** The bottom-right key of a 15-key Stream Deck (row and column count from 0), empty in the kit. */
export const PANIC_KEY = { row: 2, column: 4 };

/** What a key in Companion does, as far as Ablecon cares. */
export interface KeyInfo {
  connectionId: string | null; // the Ablecon connection it uses, null when it isn't an Ablecon key
  panic: boolean; // it's an Oh CRAP! button
}

export interface ControlConfig {
  presetRef?: { connectionId?: string; moduleId?: string; presetId?: string } | null;
  steps?: Record<string, { action_sets?: Record<string, Array<{ connectionId?: string; definitionId?: string }> | undefined> }>;
}

/**
 * Reads a key's settings (from Companion's controls.watchControl): a key placed from an Ablecon
 * preset (as in the kit), or a plain key whose actions use an Ablecon connection.
 */
export function keyInfo(config: ControlConfig | null | undefined, ableconIds: Set<string>): KeyInfo {
  const ref = config?.presetRef;
  if (ref?.moduleId === MODULE_ID) return { connectionId: ref.connectionId ?? null, panic: ref.presetId === PANIC_PRESET };
  const actions = Object.values(config?.steps ?? {}).flatMap((st) => Object.values(st.action_sets ?? {}).flatMap((a) => a ?? []));
  const ours = actions.filter((a) => a.connectionId && ableconIds.has(a.connectionId));
  if (!ours.length) return { connectionId: null, panic: false };
  return { connectionId: ours[0].connectionId!, panic: ours.some((a) => a.definitionId === PANIC_PRESET) };
}

export type PanicPlan =
  | { do: 'panic'; page: number; row: number; column: number; connectionId: string }
  | { skip: 'present' | 'no-page' | 'taken' };

/**
 * Where the Oh CRAP! button goes: on the page with the most Ablecon keys, in PANIC_KEY, only if no
 * Oh CRAP! button is anywhere already and that key is empty (Companion would replace what's there).
 */
export function planPanicButton(pages: CompanionPage[], keys: Map<string, KeyInfo>): PanicPlan {
  let best: { page: CompanionPage; count: number; connectionId: string } | null = null;
  for (const page of pages) {
    let count = 0;
    let connectionId: string | null = null;
    for (const cols of Object.values(page.controls ?? {})) {
      for (const id of Object.values(cols ?? {})) {
        const k = id ? keys.get(id) : undefined;
        if (k?.panic) return { skip: 'present' };
        if (k?.connectionId) (count++, (connectionId ??= k.connectionId));
      }
    }
    if (count && connectionId && (!best || count > best.count)) best = { page, count, connectionId };
  }
  if (!best) return { skip: 'no-page' };
  if (best.page.controls?.[PANIC_KEY.row]?.[PANIC_KEY.column]) return { skip: 'taken' };
  return { do: 'panic', page: best.page.number, ...PANIC_KEY, connectionId: best.connectionId };
}

/** Whether Ablecon has already dealt with the Oh CRAP! button (placed it, or found it or no room). */
async function panicDone(stateFile: string | null | undefined): Promise<boolean> {
  if (!stateFile) return false;
  try {
    return !!(JSON.parse(await readFile(stateFile, 'utf8')) as { panicButton?: unknown }).panicButton;
  } catch {
    return false;
  }
}

/** Whether a button page still has to be added: its connection was made, but adding the page failed. */
async function buttonsOwed(stateFile: string | null | undefined): Promise<boolean> {
  if (!stateFile) return false;
  try {
    return (JSON.parse(await readFile(stateFile, 'utf8')) as { buttonsOwed?: unknown }).buttonsOwed === true;
  } catch {
    return false;
  }
}

const rememberPanic = (stateFile: string, outcome: string) => remember(stateFile, { panicButton: { outcome, at: new Date().toISOString() } });

async function remember(stateFile: string, what: Record<string, unknown>) {
  let state: Record<string, unknown> = {};
  try {
    state = JSON.parse(await readFile(stateFile, 'utf8'));
  } catch {
    // first time
  }
  await mkdir(path.dirname(stateFile), { recursive: true });
  await writeFile(stateFile, `${JSON.stringify({ ...state, ...what }, null, 2)}\n`);
}

// ---- talking to Companion ---------------------------------------------------------------

interface Pending {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  subscription: boolean;
}

/** Just enough of a tRPC (v11) WebSocket client for the calls below. */
export class TrpcSocket {
  #ws: WebSocket;
  #next = 1;
  #pending = new Map<number, Pending>();

  private constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.on('message', (raw) => this.#onMessage(String(raw)));
    ws.on('close', () => {
      for (const p of this.#pending.values()) p.reject(new Error('Companion closed the connection'));
      this.#pending.clear();
    });
  }

  static open(url: string, timeoutMs = 3000): Promise<TrpcSocket> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, { handshakeTimeout: timeoutMs });
      ws.once('open', () => resolve(new TrpcSocket(ws)));
      ws.once('error', (err) => reject(err));
    });
  }

  #onMessage(text: string) {
    let msg: { id?: number; result?: { type?: string; data?: unknown }; error?: { message?: string } };
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    const p = typeof msg.id === 'number' ? this.#pending.get(msg.id) : undefined;
    if (!p) return;
    if (msg.error) {
      this.#pending.delete(msg.id!);
      p.reject(new Error(msg.error.message ?? 'Companion reported an error'));
    } else if (msg.result?.type === 'data') {
      this.#pending.delete(msg.id!);
      if (p.subscription) this.#send({ id: msg.id, method: 'subscription.stop' });
      p.resolve(msg.result.data);
    }
  }

  #send(msg: object) {
    this.#ws.send(JSON.stringify(msg));
  }

  #request(method: 'query' | 'mutation' | 'subscription', procedure: string, input: unknown, timeoutMs: number): Promise<unknown> {
    const id = this.#next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`Companion didn't answer ${procedure}`));
      }, timeoutMs);
      this.#pending.set(id, {
        resolve: (d) => (clearTimeout(timer), resolve(d)),
        reject: (e) => (clearTimeout(timer), reject(e)),
        subscription: method === 'subscription',
      });
      this.#send({ id, method, params: { path: procedure, input } });
    });
  }

  mutation(procedure: string, input: unknown, timeoutMs = 30000): Promise<unknown> {
    return this.#request('mutation', procedure, input, timeoutMs);
  }

  /** The first value a subscription sends (its current state), then stops it. */
  first(procedure: string, input?: unknown, timeoutMs = 10000): Promise<unknown> {
    return this.#request('subscription', procedure, input, timeoutMs);
  }

  close() {
    this.#ws.close();
  }
}

async function installedVersions(rpc: TrpcSocket): Promise<string[]> {
  const update = (await rpc.first('instances.modules.watch')) as { info?: Record<string, { installedVersions?: Array<{ versionId: string }> }> };
  return (update.info?.[`connection:${MODULE_ID}`]?.installedVersions ?? []).map((v) => v.versionId);
}

async function ableconConnections(rpc: TrpcSocket): Promise<CompanionConnection[]> {
  const updates = (await rpc.first('instances.connections.watch')) as Array<{ type: string; info?: Record<string, CompanionConnection & { moduleId: string }> }>;
  const init = updates.find((u) => u.type === 'init');
  return Object.values(init?.info ?? {})
    .filter((c) => c.moduleId === MODULE_ID)
    .map(({ id, label, moduleVersionId, enabled }) => ({ id, label, moduleVersionId, enabled }));
}

async function companionPages(rpc: TrpcSocket): Promise<CompanionPage[]> {
  const init = (await rpc.first('pages.watch')) as { order?: string[]; pages?: Record<string, { name?: string; controls?: CompanionPage['controls'] } | undefined> };
  return (init.order ?? []).map((id, i) => ({
    number: i + 1,
    name: init.pages?.[id]?.name ?? '',
    controls: init.pages?.[id]?.controls ?? {},
  }));
}

/** Every key in Companion, read as Ablecon keys or not. */
async function readKeys(rpc: TrpcSocket, pages: CompanionPage[], ableconIds: Set<string>): Promise<Map<string, KeyInfo>> {
  const keys = new Map<string, KeyInfo>();
  for (const page of pages) {
    for (const cols of Object.values(page.controls ?? {})) {
      for (const id of Object.values(cols ?? {})) {
        if (!id || keys.has(id)) continue;
        const update = (await rpc.first('controls.watchControl', { controlId: id })) as { config?: ControlConfig } | null;
        keys.set(id, keyInfo(update?.config, ableconIds));
      }
    }
  }
  return keys;
}

/**
 * Imports the button page the way Companion's Import screen does: upload the file, then import its
 * page onto `page` (null: a new page at the end), with its Ablecon buttons using `connectionId`.
 */
async function importButtonPage(rpc: TrpcSocket, file: string, page: number | null, connectionId: string): Promise<void> {
  const data = await readFile(file);
  const exported = JSON.parse(data.toString('utf8')) as { instances?: Record<string, { moduleId?: string } | null> };
  const connectionIdRemapping: Record<string, string> = {};
  for (const [id, c] of Object.entries(exported.instances ?? {})) connectionIdRemapping[id] = c?.moduleId === MODULE_ID ? connectionId : '_ignore';

  const sessionId = (await rpc.mutation('importExport.prepareImport.start', { name: path.basename(file), size: data.length })) as string;
  await rpc.mutation('importExport.prepareImport.uploadChunk', { sessionId, offset: 0, data: data.toString('base64') });
  const [problem] = (await rpc.mutation('importExport.prepareImport.complete', {
    sessionId,
    expectedChecksum: createHash('sha1').update(data).digest('hex'),
    userData: null,
  })) as [string | null, unknown];
  if (problem) throw new Error(`Companion couldn't read the button page: ${problem}`);
  await rpc.mutation('importExport.importSinglePage', { targetPage: page ?? -1, sourcePage: 1, connectionIdRemapping });
}

/** Companion answers these calls with null when they worked and a message when they didn't. */
function ok(result: unknown, what: string) {
  if (typeof result === 'string' && result) throw new Error(`${what}: ${result}`);
}

export type CompanionResult =
  | { state: 'absent' } // Companion has never run on this Mac
  | { state: 'not-running'; url: string }
  | { state: 'waiting'; url: string; steps: Step[] } // changes are due, but Live is playing
  // steps: what was changed (often none); buttonPage: Companion has a page called "Ablecon" now
  // panicButton: what became of the Oh CRAP! button this time (undefined: not looked at)
  | { state: 'ok'; url: string; version: string; steps: Step[]; buttonPage: boolean; panicButton?: 'placed' | 'present' | 'no-page' | 'taken' };

export interface EnsureOptions {
  tgz: string; // the module package this Ablecon carries
  ablePort: number; // where a new connection should find Ablecon
  url?: string | null; // Companion's /trpc address (default: from its settings)
  companionDir?: string;
  busy?: () => boolean; // true while Live is playing: make no changes
  buttons?: string | null; // the button page this Ablecon carries (ablecon-buttons.companionconfig)
  addButtons?: boolean; // add the button page even though an Ablecon connection exists (on request)
  // Where Ablecon remembers it has dealt with the Oh CRAP! button; without it, it isn't added.
  stateFile?: string | null;
}

/** Brings Companion's Ablecon module and connection up to date. Throws if Companion refuses a change. */
export async function ensureCompanion(opts: EnsureOptions): Promise<CompanionResult> {
  const version = packageVersion(opts.tgz);
  if (!version) throw new Error(`not an Ablecon module package: ${opts.tgz}`);
  const url = opts.url === undefined ? await companionUrl(opts.companionDir) : opts.url;
  if (!url) return { state: 'absent' };

  let rpc: TrpcSocket;
  try {
    rpc = await TrpcSocket.open(url);
  } catch {
    return { state: 'not-running', url };
  }
  try {
    const connections = await ableconConnections(rpc);
    const pages = opts.buttons ? await companionPages(rpc) : null;
    const owed = await buttonsOwed(opts.stateFile);
    const steps = planCompanion(await installedVersions(rpc), connections, version, pages, opts.addButtons || owed);
    if (steps.length && opts.busy?.()) return { state: 'waiting', url, steps };
    // Remembered until the page is in: next time there is a connection, so it wouldn't be planned again.
    const adding = steps.some((s) => s.do === 'buttons');
    if (opts.stateFile && adding && !owed) await remember(opts.stateFile, { buttonsOwed: true });
    let connectionId: string | null = null; // the connection the buttons use
    for (const step of steps) {
      if (step.do === 'install') {
        const tarBuffer = (await readFile(opts.tgz)).toString('base64');
        const result = await rpc.mutation('instances.modulesManager.installModuleTar', { tarBuffer });
        if (!(typeof result === 'string' && /already exists/.test(result))) ok(result, 'Companion refused the module');
      } else if (step.do === 'add') {
        const id = (await rpc.mutation('instances.connections.add', {
          module: { type: MODULE_ID },
          label: CONNECTION_LABEL,
          versionId: step.version,
        })) as string;
        // Companion may have renamed it (if "ablecon" was taken); keep its label.
        const label = (await ableconConnections(rpc)).find((c) => c.id === id)?.label ?? CONNECTION_LABEL;
        ok(
          await rpc.mutation('instances.connections.setConfig', {
            connectionId: id,
            label,
            enabled: true,
            config: { host: '127.0.0.1', port: opts.ablePort },
          }),
          'Companion refused the connection settings',
        );
        connectionId = id;
      } else if (step.do === 'buttons') {
        connectionId ??= (connections.find((c) => c.label === CONNECTION_LABEL) ?? connections[0])?.id ?? null;
        if (!connectionId) throw new Error('no Ablecon connection in Companion for the buttons to use');
        await importButtonPage(rpc, opts.buttons!, step.page, connectionId);
      } else if (step.do === 'upgrade') {
        ok(
          await rpc.mutation('instances.connections.setModuleAndVersion', { connectionId: step.id, moduleId: MODULE_ID, versionId: step.version }),
          `Companion didn't move "${step.label}" to module ${step.version}`,
        );
      } else if (step.do === 'enable') {
        await rpc.mutation('instances.connections.setEnabled', { connectionId: step.id, enabled: true });
      }
    }
    if (opts.stateFile && (adding || owed)) await remember(opts.stateFile, { buttonsOwed: false });
    const buttonPage = steps.some((s) => s.do === 'buttons') || !!pages?.some(isButtonPage);

    // The Oh CRAP! button: once, and onto a button page just added (the kit page has no such key).
    // Every key is read after the changes above, which may have added the page.
    let panicButton: Extract<CompanionResult, { state: 'ok' }>['panicButton'];
    const pageAdded = steps.some((s) => s.do === 'buttons');
    if (opts.stateFile && (pageAdded || !(await panicDone(opts.stateFile)))) {
      const ids = new Set((await ableconConnections(rpc)).map((c) => c.id));
      const now = await companionPages(rpc);
      const plan = planPanicButton(now, await readKeys(rpc, now, ids));
      if ('skip' in plan) {
        panicButton = plan.skip;
      } else {
        // Live started meanwhile: next time (Companion's changes above are done and reported).
        if (opts.busy?.()) return { state: 'ok', url, version, steps, buttonPage };
        const placed = await rpc.mutation('controls.importPreset', {
          connectionId: plan.connectionId,
          presetId: PANIC_PRESET,
          location: { pageNumber: plan.page, row: plan.row, column: plan.column },
          variableValues: null,
          mode: 'reference',
        });
        if (!placed) throw new Error("Companion didn't add the Oh CRAP! button");
        steps.push(plan);
        panicButton = 'placed';
      }
      await rememberPanic(opts.stateFile, panicButton);
    }
    return { state: 'ok', url, version, steps, buttonPage, panicButton };
  } finally {
    rpc.close();
  }
}
